-- Cobro con Stripe Checkout (ADR 0011).
--  * place_order deja el pedido en AWAITING_PAYMENT y ya no encola.
--  * confirm_order_payment (solo service_role, la llama stripe-webhook) deduplica por event_id,
--    comprueba importe y moneda y, en la misma transaccion, pasa a PENDING y encola order.created.
--  * expire_order_payment cancela el pedido cuando caduca la sesion de Checkout.
-- La decision replica decidePayment (packages/domain/src/payments.ts).

-- ========== Estados ==========
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check
  CHECK (status = ANY (ARRAY['AWAITING_PAYMENT','PENDING','PROCESSING','COMPLETED','FAILED','CANCELLED']));

-- ========== Eventos de Stripe ya procesados ==========
-- La PK es la idempotencia: Stripe reintenta y reenvia, y cada event_id se aplica una sola vez.
CREATE TABLE public.stripe_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.stripe_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stripe_events FROM anon, authenticated;

-- ========== Cobros ==========
-- 'unmatched': se cobro pero no cuadra (importe, moneda o pedido cancelado). Queda para conciliar.
CREATE TABLE public.payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('stripe', 'fake')),
  provider_ref TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'unmatched')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref)
);
CREATE UNIQUE INDEX payments_one_success_per_order ON public.payments (order_id) WHERE status = 'succeeded';
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE ON public.payments FROM anon, authenticated;

CREATE POLICY "payments_select_own"
  ON public.payments FOR SELECT
  TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = payments.order_id AND o.user_id = auth.uid()));

-- ========== Confirmacion del cobro ==========
CREATE OR REPLACE FUNCTION public.confirm_order_payment(
  p_event_id text,
  p_order_id uuid,
  p_provider text,
  p_provider_ref text,
  p_amount_minor integer,
  p_currency text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_decision text;
BEGIN
  -- FOR UPDATE: dos eventos del mismo pedido a la vez se serializan y el segundo ve PENDING.
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;

  INSERT INTO public.stripe_events (event_id, type, order_id)
  VALUES (p_event_id, 'checkout.session.completed', CASE WHEN v_order.id IS NULL THEN NULL ELSE p_order_id END)
  ON CONFLICT (event_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'duplicate';
  END IF;

  IF v_order.id IS NULL THEN
    RETURN 'order-not-found';
  END IF;

  v_decision := CASE
    WHEN v_order.status IN ('PENDING', 'PROCESSING', 'COMPLETED') THEN 'duplicate'
    WHEN v_order.status <> 'AWAITING_PAYMENT' THEN 'not-payable'
    WHEN lower(p_currency) <> 'eur' THEN 'currency-mismatch'
    WHEN p_amount_minor <> round(v_order.total * 100) THEN 'amount-mismatch'
    ELSE 'mark-paid'
  END;

  IF v_decision = 'duplicate' THEN
    RETURN v_decision;
  END IF;

  INSERT INTO public.payments (order_id, provider, provider_ref, amount_minor, currency, status)
  VALUES (p_order_id, p_provider, p_provider_ref, p_amount_minor, lower(p_currency),
          CASE WHEN v_decision = 'mark-paid' THEN 'succeeded' ELSE 'unmatched' END)
  ON CONFLICT (provider, provider_ref) DO NOTHING;

  IF v_decision = 'mark-paid' THEN
    UPDATE public.orders SET status = 'PENDING', failure_reason = NULL WHERE id = p_order_id;
    PERFORM public.enqueue_order_event(p_order_id);
    PERFORM public.kick_order_worker();
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, integer, text) TO service_role;

-- ========== Sesion de Checkout caducada ==========
CREATE OR REPLACE FUNCTION public.expire_order_payment(p_event_id text, p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.stripe_events (event_id, type, order_id)
  SELECT p_event_id, 'checkout.session.expired', o.id FROM (SELECT p_order_id AS id) x
    LEFT JOIN public.orders o ON o.id = x.id
  ON CONFLICT (event_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'duplicate';
  END IF;

  UPDATE public.orders SET status = 'CANCELLED', failure_reason = 'PAYMENT_EXPIRED'
   WHERE id = p_order_id AND status = 'AWAITING_PAYMENT';
  RETURN CASE WHEN FOUND THEN 'cancelled' ELSE 'ignored' END;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.expire_order_payment(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_order_payment(text, uuid) TO service_role;

-- ========== place_order: espera el cobro ==========
CREATE OR REPLACE FUNCTION public.place_order(
  p_items jsonb,
  p_customer_name text,
  p_customer_email text,
  p_shipping_address text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_name text := btrim(coalesce(p_customer_name, ''));
  v_email text := btrim(coalesce(p_customer_email, ''));
  v_address text := btrim(coalesce(p_shipping_address, ''));
  v_line jsonb;
  v_product public.products%ROWTYPE;
  v_qty numeric;
  v_seen uuid[] := '{}';
  v_snapshot jsonb := '[]'::jsonb;
  v_total numeric := 0;
  v_order_id uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '28000';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ORDER' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_items) > 20 THEN
    RAISE EXCEPTION 'TOO_MANY_LINES' USING ERRCODE = '22023';
  END IF;

  IF char_length(v_name) NOT BETWEEN 2 AND 80 OR p_customer_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'INVALID_NAME' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_email) > 254 OR v_email !~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' THEN
    RAISE EXCEPTION 'INVALID_EMAIL' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_address) NOT BETWEEN 5 AND 200 OR p_shipping_address ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'INVALID_ADDRESS' USING ERRCODE = '22023';
  END IF;

  -- Serializa contar + insertar: sin el cerrojo, dos llamadas a la vez pasan el mismo recuento.
  PERFORM pg_advisory_xact_lock(hashtext('public.place_order'));

  IF (SELECT count(*) FROM public.orders
       WHERE user_id = v_user AND created_at > now() - interval '10 minutes') >= 3
     OR (SELECT count(*) FROM public.orders
          WHERE user_id = v_user AND created_at > now() - interval '24 hours') >= 10
     OR (SELECT count(*) FROM public.orders
          WHERE lower(customer_email) = lower(v_email) AND created_at > now() - interval '24 hours') >= 5
     OR (SELECT count(*) FROM public.orders
          WHERE created_at > now() - interval '24 hours') >= 100
  THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = 'PT429';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(v_line->'quantity') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = '22023';
    END IF;
    v_qty := (v_line->>'quantity')::numeric;
    IF v_qty <= 0 OR v_qty <> trunc(v_qty) OR v_qty > 100 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = '22023';
    END IF;

    BEGIN
      SELECT * INTO v_product FROM public.products WHERE id = (v_line->>'product_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'UNKNOWN_PRODUCT' USING ERRCODE = '22023';
    END;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'UNKNOWN_PRODUCT' USING ERRCODE = '22023';
    END IF;
    IF v_product.id = ANY (v_seen) THEN
      RAISE EXCEPTION 'DUPLICATE_PRODUCT' USING ERRCODE = '22023';
    END IF;
    v_seen := v_seen || v_product.id;

    v_total := v_total + v_product.price * v_qty;
    v_snapshot := v_snapshot || jsonb_build_object(
      'product_id', v_product.id,
      'name', v_product.name,
      'price', v_product.price,
      'quantity', v_qty
    );
  END LOOP;

  -- Sin encolar: order.created sale de confirm_order_payment cuando se confirma el cobro.
  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status)
  VALUES (v_email, v_name, v_address, v_snapshot, v_total, v_user, 'AWAITING_PAYMENT')
  RETURNING id INTO v_order_id;

  RETURN v_order_id;
END;
$$;

-- ========== Reproceso: solo pedidos pagados ==========
CREATE OR REPLACE FUNCTION public.request_order_processing(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
BEGIN
  -- FOR UPDATE: una segunda pulsacion simultanea espera y ve el evento ya encolado.
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status IN ('AWAITING_PAYMENT', 'CANCELLED') THEN
    RAISE EXCEPTION 'NOT_PAID' USING ERRCODE = 'PT402';
  END IF;
  IF v_order.status IN ('COMPLETED', 'PROCESSING') THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pgmq.q_order_events WHERE message->>'order_id' = p_order_id::text) THEN
    RETURN;
  END IF;
  IF v_order.redrive_count >= 3 THEN
    RAISE EXCEPTION 'RETRY_LIMIT' USING ERRCODE = 'PT429';
  END IF;
  IF v_order.last_redrive_at > now() - interval '60 seconds' THEN
    RAISE EXCEPTION 'RETRY_TOO_SOON' USING ERRCODE = 'PT429';
  END IF;

  UPDATE public.orders
     SET status = 'PENDING', failure_reason = NULL,
         redrive_count = redrive_count + 1, last_redrive_at = now()
   WHERE id = p_order_id;
  PERFORM public.enqueue_order_event(p_order_id);
  PERFORM public.kick_order_worker();
END;
$$;
