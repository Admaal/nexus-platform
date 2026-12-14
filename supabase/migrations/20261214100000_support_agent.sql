-- Agente de postventa (ADR 0013): el modelo propone, la persona confirma.
-- Reglas: packages/domain/src/agent.ts y refunds.ts; pgTAP: supabase/tests/database/support_agent.test.sql.
-- Vuelta atrás: supabase/rollbacks/20261214100000_support_agent.down.sql

-- ========== Propuestas del agente ==========
-- El agente solo crea propuestas; la acción la ejecuta confirm_agent_proposal con el JWT de la persona.
CREATE TABLE public.agent_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('cancel_order')),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'confirmed', 'rejected', 'expired')),
  refund_minor INTEGER NOT NULL CHECK (refund_minor >= 0),
  result TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ
);
-- Una sola propuesta abierta por pedido y acción: repetir la petición devuelve la misma.
CREATE UNIQUE INDEX agent_proposals_one_open
  ON public.agent_proposals (order_id, action) WHERE status = 'proposed';
CREATE INDEX idx_agent_proposals_user ON public.agent_proposals (user_id);
ALTER TABLE public.agent_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_proposals FROM anon, authenticated;
GRANT SELECT ON public.agent_proposals TO authenticated;

CREATE POLICY "agent_proposals_select_own"
  ON public.agent_proposals FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

-- ========== Auditoría de turnos ==========
-- Qué pidió la persona, qué herramientas usó el modelo y con qué resultado. Solo service_role.
CREATE TABLE public.agent_turns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  outcome TEXT NOT NULL DEFAULT 'started' CHECK (outcome IN ('started', 'ok', 'error')),
  user_message TEXT,
  reply TEXT,
  tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  duration_ms INTEGER
);
CREATE INDEX idx_agent_turns_user_created ON public.agent_turns (user_id, created_at);
CREATE INDEX idx_agent_turns_created ON public.agent_turns (created_at);
ALTER TABLE public.agent_turns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_turns FROM anon, authenticated;

-- ========== Cuota antes de llamar al modelo ==========
-- Límites de AGENT_LIMITS (agent.ts): 20 turnos por persona en 24 h y 300 al día en total.
CREATE OR REPLACE FUNCTION public.start_agent_turn()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_user_turns int;
  v_all_turns int;
  v_turn uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '42501';
  END IF;
  -- Serializa el recuento y el alta: dos peticiones simultáneas no se cuelan por el mismo hueco.
  PERFORM pg_advisory_xact_lock(hashtext('agent_turns_quota'));

  SELECT count(*) INTO v_all_turns FROM public.agent_turns WHERE created_at >= date_trunc('day', now());
  IF v_all_turns >= 300 THEN
    RETURN jsonb_build_object('decision', 'daily-cap');
  END IF;
  SELECT count(*) INTO v_user_turns FROM public.agent_turns
   WHERE user_id = v_user AND created_at > now() - interval '24 hours';
  IF v_user_turns >= 20 THEN
    RETURN jsonb_build_object('decision', 'rate-limited');
  END IF;

  INSERT INTO public.agent_turns (user_id) VALUES (v_user) RETURNING id INTO v_turn;
  RETURN jsonb_build_object('decision', 'ok', 'turn_id', v_turn);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.start_agent_turn() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_agent_turn() TO authenticated;

-- ========== Proponer una cancelación ==========
-- La herramienta del modelo. Recibe la ref corta de un pedido propio; el importe sale de payments.
-- Misma regla que request_order_cancellation (decideCancellation en refunds.ts), sin cambiar nada.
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
REVOKE EXECUTE ON FUNCTION public.propose_order_cancellation(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.propose_order_cancellation(text) TO authenticated;

-- ========== La persona confirma o rechaza ==========
-- Misma regla que decideProposalConfirmation (agent.ts). Idempotente: repetir devuelve el resultado guardado.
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
REVOKE EXECUTE ON FUNCTION public.confirm_agent_proposal(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_agent_proposal(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.reject_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = auth.uid()
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;
  IF v_status <> 'proposed' THEN
    RETURN 'already-decided';
  END IF;
  UPDATE public.agent_proposals SET status = 'rejected', decided_at = now() WHERE id = p_proposal_id;
  RETURN 'rejected';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.reject_agent_proposal(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_agent_proposal(uuid) TO authenticated;
