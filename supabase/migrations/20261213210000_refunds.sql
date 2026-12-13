-- Cancelación por el cliente y reembolso por la cola (ADR 0012).
-- Reglas: packages/domain/src/refunds.ts y payments.ts; pgTAP: supabase/tests/database/refunds.test.sql.
-- Vuelta atrás: supabase/rollbacks/20261213210000_refunds.down.sql

-- ========== Estados nuevos ==========
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check
  CHECK (status = ANY (ARRAY['AWAITING_PAYMENT','PENDING','PROCESSING','COMPLETED','FAILED','CANCELLED','REFUNDING','REFUNDED']));

ALTER TABLE public.shipments DROP CONSTRAINT IF EXISTS shipments_status_check;
ALTER TABLE public.shipments ADD CONSTRAINT shipments_status_check
  CHECK (status = ANY (ARRAY['PENDING','IN_TRANSIT','DELIVERED','FAILED','CANCELLED']));

-- Cancelado es final, como entregado: un reintento del worker no lo vuelve a poner en camino.
-- Función propia: la reversión de 20261130230000 borra keep_shipment_delivered().
CREATE OR REPLACE FUNCTION public.keep_shipment_cancelled()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RETURN NULL; -- descarta el cambio sin error
END;
$$;
REVOKE EXECUTE ON FUNCTION public.keep_shipment_cancelled() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_keep_shipment_cancelled ON public.shipments;
CREATE TRIGGER trigger_keep_shipment_cancelled
  BEFORE UPDATE ON public.shipments
  FOR EACH ROW
  WHEN (OLD.status = 'CANCELLED' AND NEW.status IS DISTINCT FROM 'CANCELLED')
  EXECUTE FUNCTION public.keep_shipment_cancelled();

-- ========== Reembolsos ==========
-- Uno por cobro y siempre total: el importe sale de payments, nunca del cliente.
CREATE TABLE public.refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('USER_CANCELLED', 'ORPHAN_PAYMENT')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded')),
  provider_refund_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX idx_refunds_order ON public.refunds (order_id);
ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.refunds FROM anon, authenticated;

CREATE POLICY "refunds_select_own"
  ON public.refunds FOR SELECT
  TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = refunds.order_id AND o.user_id = auth.uid()));

-- Crea el reembolso de un cobro y lo encola en la misma transacción. Sin efecto si ya existe.
CREATE OR REPLACE FUNCTION public.request_refund(p_payment_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
DECLARE
  v_refund public.refunds%ROWTYPE;
BEGIN
  INSERT INTO public.refunds (payment_id, order_id, reason, amount_minor)
  SELECT p.id, p.order_id, p_reason, p.amount_minor FROM public.payments p WHERE p.id = p_payment_id
  ON CONFLICT (payment_id) DO NOTHING
  RETURNING * INTO v_refund;

  IF v_refund.id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pgmq.send('order_events', jsonb_build_object(
    'event_id', gen_random_uuid(),
    'type', 'refund.requested',
    'order_id', v_refund.order_id,
    'refund_id', v_refund.id,
    'correlation_id', gen_random_uuid()
  ));
  PERFORM public.kick_order_worker();
END;
$$;
REVOKE EXECUTE ON FUNCTION public.request_refund(uuid, text) FROM PUBLIC, anon, authenticated;

-- ========== Confirmación del cobro: ningún cobro se queda sin pedido ==========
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
  v_payment_id uuid;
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
    WHEN v_order.status IN ('PENDING', 'PROCESSING', 'COMPLETED') THEN
      CASE WHEN EXISTS (SELECT 1 FROM public.payments
                         WHERE order_id = p_order_id AND provider = p_provider AND provider_ref = p_provider_ref)
           THEN 'duplicate' ELSE 'already-paid' END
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
  ON CONFLICT (provider, provider_ref) DO NOTHING
  RETURNING id INTO v_payment_id;

  IF v_decision = 'mark-paid' THEN
    UPDATE public.orders SET status = 'PENDING', failure_reason = NULL WHERE id = p_order_id;
    PERFORM public.enqueue_order_event(p_order_id);
    PERFORM public.kick_order_worker();
  ELSIF v_payment_id IS NOT NULL THEN
    -- Se cobró pero no paga el pedido: se devuelve solo, por la cola.
    PERFORM public.request_refund(v_payment_id, 'ORPHAN_PAYMENT');
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, integer, text) TO service_role;

-- ========== Cancelación por el cliente ==========
CREATE OR REPLACE FUNCTION public.request_order_cancellation(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_payment_id uuid;
  v_decision text;
BEGIN
  -- FOR UPDATE en pedido y envío: el worker y el trigger de entrega esperan a que se decida.
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'order-not-found';
  END IF;
  SELECT status INTO v_shipment FROM public.shipments WHERE order_id = p_order_id FOR UPDATE;

  v_decision := CASE
    WHEN v_order.status IN ('CANCELLED', 'REFUNDING', 'REFUNDED') THEN 'already-cancelled'
    WHEN v_order.status = 'AWAITING_PAYMENT' THEN 'cancel-unpaid'
    WHEN v_order.status NOT IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN 'not-cancellable'
    WHEN v_shipment = 'DELIVERED' THEN 'too-late'
    ELSE 'cancel-and-refund'
  END;

  IF v_decision = 'cancel-and-refund' THEN
    SELECT id INTO v_payment_id FROM public.payments WHERE order_id = p_order_id AND status = 'succeeded';
    -- Pedidos anteriores al cobro (ADR 0011): no hay dinero que devolver.
    IF v_payment_id IS NULL THEN
      v_decision := 'cancel-unpaid';
    END IF;
  END IF;

  IF v_decision = 'cancel-unpaid' THEN
    UPDATE public.orders SET status = 'CANCELLED', failure_reason = 'USER_CANCELLED' WHERE id = p_order_id;
    UPDATE public.shipments SET status = 'CANCELLED' WHERE order_id = p_order_id AND status <> 'DELIVERED';
  ELSIF v_decision = 'cancel-and-refund' THEN
    UPDATE public.orders SET status = 'REFUNDING', failure_reason = 'USER_CANCELLED' WHERE id = p_order_id;
    UPDATE public.shipments SET status = 'CANCELLED' WHERE order_id = p_order_id;
    PERFORM public.request_refund(v_payment_id, 'USER_CANCELLED');
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.request_order_cancellation(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_order_cancellation(uuid) TO authenticated;

-- ========== El worker confirma el reembolso ==========
CREATE OR REPLACE FUNCTION public.complete_refund(p_refund_id uuid, p_provider_refund_id text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_refund public.refunds%ROWTYPE;
BEGIN
  SELECT * INTO v_refund FROM public.refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'refund-not-found';
  END IF;
  IF v_refund.status = 'succeeded' THEN
    RETURN 'duplicate';
  END IF;

  UPDATE public.refunds
     SET status = 'succeeded', provider_refund_id = p_provider_refund_id, completed_at = now()
   WHERE id = p_refund_id;

  IF v_refund.reason = 'USER_CANCELLED' THEN
    UPDATE public.orders SET status = 'REFUNDED' WHERE id = v_refund.order_id AND status = 'REFUNDING';
  END IF;
  RETURN 'refunded';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.complete_refund(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_refund(uuid, text) TO service_role;

-- ========== DLQ: solo un order.created fallido marca el pedido como FAILED ==========
-- Un reembolso que no se puede ejecutar queda pendiente (y en la DLQ) sin tocar el pedido,
-- y un order.created viejo no pisa un pedido cancelado o reembolsado.
CREATE OR REPLACE FUNCTION public.worker_dead_letter(p_msg_id bigint, p_payload jsonb, p_reason text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  PERFORM pgmq.send('order_events_dlq', p_payload || jsonb_build_object(
    'dlq_reason', p_reason,
    'error', p_error,
    'failed_at', now()
  ));
  PERFORM pgmq.archive('order_events', p_msg_id);

  IF coalesce(p_payload->>'type', 'order.created') = 'order.created' THEN
    UPDATE public.orders
       SET status = 'FAILED', failure_reason = p_reason || ': ' || p_error
     WHERE id = (p_payload->>'order_id')::uuid AND status IN ('PENDING', 'PROCESSING', 'FAILED');
  END IF;
END;
$$;

-- ========== Reprocesar: un pedido cancelado tras pagar tampoco ==========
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
  IF v_order.status IN ('REFUNDING', 'REFUNDED') THEN
    RAISE EXCEPTION 'ORDER_CANCELLED' USING ERRCODE = 'PT409';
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
