-- Revierte 20261215100000_operator_approval.sql: vuelve el reembolso inmediato al confirmar.
-- Las propuestas en espera no se ejecutan: pasan a expired. Las rechazadas por un operador, a rejected.
BEGIN;

DROP FUNCTION IF EXISTS public.decide_agent_approval(uuid, boolean);
DROP FUNCTION IF EXISTS public.list_pending_approvals();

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

CREATE OR REPLACE FUNCTION public.propose_order_cancellation(p_order_ref text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref text := upper(trim(coalesce(p_order_ref, '')));
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_refund int;
  v_decision text;
  v_proposal public.agent_proposals%ROWTYPE;
  v_matches int;
BEGIN
  IF auth.uid() IS NULL OR v_ref !~ '^[0-9A-F]{8}$' THEN
    RETURN jsonb_build_object('decision', 'order-not-found');
  END IF;

  SELECT count(*) INTO v_matches FROM public.orders
   WHERE user_id = auth.uid() AND upper(split_part(id::text, '-', 1)) = v_ref;
  IF v_matches <> 1 THEN
    RETURN jsonb_build_object('decision', 'order-not-found');
  END IF;
  SELECT * INTO v_order FROM public.orders
   WHERE user_id = auth.uid() AND upper(split_part(id::text, '-', 1)) = v_ref
   FOR UPDATE;
  SELECT status INTO v_shipment FROM public.shipments WHERE order_id = v_order.id;

  v_decision := CASE
    WHEN v_order.status IN ('CANCELLED', 'REFUNDING', 'REFUNDED') THEN 'already-cancelled'
    WHEN v_order.status = 'AWAITING_PAYMENT' THEN 'cancel-unpaid'
    WHEN v_order.status NOT IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN 'not-cancellable'
    WHEN v_shipment = 'DELIVERED' THEN 'too-late'
    ELSE 'cancel-and-refund'
  END;

  IF v_decision NOT IN ('cancel-unpaid', 'cancel-and-refund') THEN
    RETURN jsonb_build_object('decision', v_decision, 'order_ref', v_ref);
  END IF;

  SELECT amount_minor INTO v_refund FROM public.payments WHERE order_id = v_order.id AND status = 'succeeded';
  IF v_refund IS NULL THEN
    v_decision := 'cancel-unpaid';
    v_refund := 0;
  END IF;

  -- Una propuesta abierta caducada se cierra antes de abrir otra.
  UPDATE public.agent_proposals SET status = 'expired', decided_at = now()
   WHERE order_id = v_order.id AND action = 'cancel_order' AND status = 'proposed' AND expires_at <= now();

  SELECT * INTO v_proposal FROM public.agent_proposals
   WHERE order_id = v_order.id AND action = 'cancel_order' AND status = 'proposed';
  IF NOT FOUND THEN
    INSERT INTO public.agent_proposals (user_id, order_id, action, refund_minor, expires_at)
    VALUES (auth.uid(), v_order.id, 'cancel_order', v_refund, now() + interval '15 minutes')
    RETURNING * INTO v_proposal;
  END IF;

  RETURN jsonb_build_object(
    'decision', v_decision,
    'proposal_id', v_proposal.id,
    'order_ref', v_ref,
    'refund_minor', v_proposal.refund_minor,
    'expires_at', v_proposal.expires_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_proposal public.agent_proposals%ROWTYPE;
  v_result text;
BEGIN
  SELECT * INTO v_proposal FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = auth.uid()
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;
  IF v_proposal.status = 'confirmed' THEN
    RETURN v_proposal.result;
  END IF;
  IF v_proposal.status <> 'proposed' THEN
    RETURN 'already-decided';
  END IF;
  IF v_proposal.expires_at <= now() THEN
    UPDATE public.agent_proposals SET status = 'expired', decided_at = now() WHERE id = v_proposal.id;
    RETURN 'expired';
  END IF;

  -- La misma RPC que el botón «Cancelar pedido»: comprueba dueño, bloquea y encola el reembolso.
  v_result := public.request_order_cancellation(v_proposal.order_id);
  UPDATE public.agent_proposals
     SET status = 'confirmed', result = v_result, decided_at = now()
   WHERE id = v_proposal.id;
  RETURN v_result;
END;
$$;

DROP FUNCTION IF EXISTS public.cancel_order_internal(uuid);
DROP FUNCTION IF EXISTS public.is_operator();

UPDATE public.agent_proposals SET status = 'expired', decided_at = now() WHERE status = 'awaiting_approval';
UPDATE public.agent_proposals SET status = 'rejected' WHERE status = 'declined';
DROP INDEX IF EXISTS public.idx_agent_proposals_awaiting;
DROP INDEX IF EXISTS public.agent_proposals_one_open;
CREATE UNIQUE INDEX agent_proposals_one_open
  ON public.agent_proposals (order_id, action) WHERE status = 'proposed';
ALTER TABLE public.agent_proposals DROP COLUMN IF EXISTS awaiting_since, DROP COLUMN IF EXISTS decided_by;
ALTER TABLE public.agent_proposals DROP CONSTRAINT IF EXISTS agent_proposals_status_check;
ALTER TABLE public.agent_proposals ADD CONSTRAINT agent_proposals_status_check
  CHECK (status IN ('proposed', 'confirmed', 'rejected', 'expired'));

COMMIT;
