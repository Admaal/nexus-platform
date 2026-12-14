-- Fase 3b (ADR 0016): un reembolso del asistente por encima de 200 € espera a que un operador lo apruebe.
-- El botón «Cancelar pedido» sigue directo: es una acción humana sin modelo de por medio.
-- Operador es una cuenta con app_metadata.role = 'operator', que solo puede asignar service_role.
-- Reversión: supabase/rollbacks/20261215100000_operator_approval.down.sql

-- ========== Propuestas: dos estados más y quién decide ==========
ALTER TABLE public.agent_proposals DROP CONSTRAINT agent_proposals_status_check;
ALTER TABLE public.agent_proposals ADD CONSTRAINT agent_proposals_status_check
  CHECK (status IN ('proposed', 'awaiting_approval', 'confirmed', 'rejected', 'declined', 'expired'));
ALTER TABLE public.agent_proposals
  ADD COLUMN awaiting_since TIMESTAMPTZ,
  ADD COLUMN decided_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;

-- Una propuesta en espera de aprobación sigue abierta: no se crea otra para el mismo pedido.
DROP INDEX public.agent_proposals_one_open;
CREATE UNIQUE INDEX agent_proposals_one_open
  ON public.agent_proposals (order_id, action) WHERE status IN ('proposed', 'awaiting_approval');
CREATE INDEX idx_agent_proposals_awaiting
  ON public.agent_proposals (awaiting_since) WHERE status = 'awaiting_approval';

-- ========== ¿Es operador? ==========
-- Se lee de la cuenta, no del token: retirar el rol tiene efecto en la siguiente llamada.
CREATE FUNCTION public.is_operator()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(
    (SELECT raw_app_meta_data->>'role' = 'operator' FROM auth.users WHERE id = auth.uid()),
    false);
$$;
REVOKE EXECUTE ON FUNCTION public.is_operator() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_operator() TO authenticated;

-- ========== La cancelación, sin control de dueño ==========
-- El cuerpo de request_order_cancellation (20261213210000_refunds.sql). Nadie la ejecuta directamente:
-- solo request_order_cancellation (comprueba el dueño) y decide_agent_approval (comprueba el operador).
CREATE FUNCTION public.cancel_order_internal(p_order_id uuid)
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
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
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
REVOKE EXECUTE ON FUNCTION public.cancel_order_internal(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.request_order_cancellation(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id = p_order_id AND user_id = auth.uid()) THEN
    RETURN 'order-not-found';
  END IF;
  RETURN public.cancel_order_internal(p_order_id);
END;
$$;

-- ========== Proponer: avisa si hará falta un operador ==========
-- Umbral: AGENT_LIMITS.approvalThresholdMinor (packages/domain/src/agent.ts).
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

  -- Ya confirmada y en manos de un operador: no se propone otra vez.
  IF EXISTS (SELECT 1 FROM public.agent_proposals
              WHERE order_id = v_order.id AND action = 'cancel_order' AND status = 'awaiting_approval') THEN
    RETURN jsonb_build_object('decision', 'awaiting-approval', 'order_ref', v_ref);
  END IF;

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
    'needs_approval', v_proposal.refund_minor > 20000,
    'expires_at', v_proposal.expires_at
  );
END;
$$;

-- ========== La persona confirma: por encima del umbral, espera ==========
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
  IF v_proposal.status = 'awaiting_approval' THEN
    RETURN 'awaiting-approval';
  END IF;
  IF v_proposal.status <> 'proposed' THEN
    RETURN 'already-decided';
  END IF;
  IF v_proposal.expires_at <= now() THEN
    UPDATE public.agent_proposals SET status = 'expired', decided_at = now() WHERE id = v_proposal.id;
    RETURN 'expired';
  END IF;

  -- needsOperatorApproval (packages/domain/src/agent.ts): más de 200 € espera a un operador.
  IF v_proposal.refund_minor > 20000 THEN
    UPDATE public.agent_proposals SET status = 'awaiting_approval', awaiting_since = now() WHERE id = v_proposal.id;
    RETURN 'awaiting-approval';
  END IF;

  -- La misma RPC que el botón «Cancelar pedido»: comprueba dueño, bloquea y encola el reembolso.
  v_result := public.request_order_cancellation(v_proposal.order_id);
  UPDATE public.agent_proposals
     SET status = 'confirmed', result = v_result, decided_at = now()
   WHERE id = v_proposal.id;
  RETURN v_result;
END;
$$;

-- ========== La cola del operador ==========
-- Sin correo, nombre, dirección ni id de la persona: para decidir basta el pedido y el importe.
CREATE FUNCTION public.list_pending_approvals()
RETURNS TABLE (
  proposal_id uuid,
  order_ref text,
  refund_minor integer,
  order_status text,
  shipment_status text,
  awaiting_since timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_operator() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT p.id, upper(split_part(p.order_id::text, '-', 1)), p.refund_minor, o.status, s.status, p.awaiting_since
      FROM public.agent_proposals p
      JOIN public.orders o ON o.id = p.order_id
      LEFT JOIN public.shipments s ON s.order_id = p.order_id
     WHERE p.status = 'awaiting_approval'
     ORDER BY p.awaiting_since;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.list_pending_approvals() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_pending_approvals() TO authenticated;

-- Aprobar ejecuta la misma cancelación que el botón; rechazar no toca el pedido. Idempotente.
CREATE FUNCTION public.decide_agent_approval(p_proposal_id uuid, p_approve boolean)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_proposal public.agent_proposals%ROWTYPE;
  v_result text;
BEGIN
  IF NOT public.is_operator() THEN
    RETURN 'forbidden';
  END IF;
  SELECT * INTO v_proposal FROM public.agent_proposals WHERE id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;
  IF v_proposal.status = 'confirmed' THEN
    RETURN v_proposal.result;
  END IF;
  IF v_proposal.status = 'declined' THEN
    RETURN 'declined';
  END IF;
  IF v_proposal.status <> 'awaiting_approval' THEN
    RETURN 'not-awaiting';
  END IF;

  IF p_approve THEN
    v_result := public.cancel_order_internal(v_proposal.order_id);
    UPDATE public.agent_proposals
       SET status = 'confirmed', result = v_result, decided_at = now(), decided_by = auth.uid()
     WHERE id = v_proposal.id;
    RETURN v_result;
  END IF;

  UPDATE public.agent_proposals
     SET status = 'declined', result = 'declined', decided_at = now(), decided_by = auth.uid()
   WHERE id = v_proposal.id;
  RETURN 'declined';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.decide_agent_approval(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_agent_approval(uuid, boolean) TO authenticated;
