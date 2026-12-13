-- Reversion de 20261213180000_stripe_payments.sql: vuelve a encolar en place_order.
-- Los pedidos AWAITING_PAYMENT se cancelan y los cobros registrados se pierden (en Stripe siguen).
BEGIN;

UPDATE public.orders SET status = 'FAILED', failure_reason = 'ROLLBACK_PAYMENTS'
 WHERE status IN ('AWAITING_PAYMENT', 'CANCELLED');

DROP FUNCTION IF EXISTS public.confirm_order_payment(text, uuid, text, text, integer, text);
DROP FUNCTION IF EXISTS public.expire_order_payment(text, uuid);
DROP TABLE IF EXISTS public.payments;
DROP TABLE IF EXISTS public.stripe_events;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check
  CHECK (status = ANY (ARRAY['PENDING','PROCESSING','COMPLETED','FAILED']));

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

  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id)
  VALUES (v_email, v_name, v_address, v_snapshot, v_total, v_user)
  RETURNING id INTO v_order_id;

  PERFORM public.enqueue_order_event(v_order_id);
  PERFORM public.kick_order_worker();

  RETURN v_order_id;
END;
$$;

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

COMMIT;
