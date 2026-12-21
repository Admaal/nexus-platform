-- Reversión de 20261221100000_db_hardening.sql.
BEGIN;

DROP INDEX IF EXISTS public.idx_stripe_events_order_id;
DROP INDEX IF EXISTS public.idx_stripe_events_received_at;
DROP INDEX IF EXISTS public.idx_payments_order_id;
DROP INDEX IF EXISTS public.idx_agent_proposals_order_id;
DROP INDEX IF EXISTS public.idx_agent_proposals_decided_by;
DROP INDEX IF EXISTS public.idx_agent_proposals_created_at;
DROP INDEX IF EXISTS public.idx_agent_turns_chat_id;
DROP INDEX IF EXISTS public.idx_agent_chats_created_at;

CREATE INDEX IF NOT EXISTS idx_telemetry_truck_id ON public.telemetry (truck_id);

GRANT EXECUTE ON FUNCTION public.request_refund(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.request_refund(uuid, text, text) TO service_role;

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
    PERFORM public.request_refund(v_payment_id, 'ORPHAN_PAYMENT');
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, integer, text) TO service_role;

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

CREATE OR REPLACE FUNCTION public.propose_order_cancellation(p_order_ref text, p_traceparent text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref text := upper(trim(coalesce(p_order_ref, '')));
  v_traceparent text;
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

  IF p_traceparent IS NOT NULL
     AND p_traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'
     AND split_part(p_traceparent, '-', 2) <> '00000000000000000000000000000000'
     AND split_part(p_traceparent, '-', 3) <> '0000000000000000'
  THEN
    v_traceparent := p_traceparent;
  ELSE
    v_traceparent := NULL;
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
    INSERT INTO public.agent_proposals (user_id, order_id, action, refund_minor, expires_at, traceparent)
    VALUES (auth.uid(), v_order.id, 'cancel_order', v_refund, now() + interval '15 minutes', v_traceparent)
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
REVOKE EXECUTE ON FUNCTION public.propose_order_cancellation(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.propose_order_cancellation(text, text) TO authenticated;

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

  IF v_proposal.refund_minor > 20000 THEN
    UPDATE public.agent_proposals SET status = 'awaiting_approval', awaiting_since = now() WHERE id = v_proposal.id;
    RETURN 'awaiting-approval';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id = v_proposal.order_id AND user_id = auth.uid()) THEN
    v_result := 'order-not-found';
  ELSE
    v_result := public.cancel_order_internal(v_proposal.order_id, v_proposal.traceparent);
  END IF;
  UPDATE public.agent_proposals
     SET status = 'confirmed', result = v_result, decided_at = now()
   WHERE id = v_proposal.id;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.decide_agent_approval(p_proposal_id uuid, p_approve boolean)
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
    v_result := public.cancel_order_internal(v_proposal.order_id, v_proposal.traceparent);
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

CREATE OR REPLACE FUNCTION public.request_order_processing(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
BEGIN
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

CREATE OR REPLACE FUNCTION public.is_operator()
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

CREATE OR REPLACE FUNCTION public.purge_expired_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  DELETE FROM public.orders WHERE created_at < now() - interval '30 days';

  DELETE FROM public.telemetry
   WHERE "timestamp" < now() - interval '7 days' OR "timestamp" > now() + interval '1 day';

  DELETE FROM pgmq.a_order_events WHERE archived_at < now() - interval '7 days';
  DELETE FROM pgmq.q_order_events_dlq WHERE enqueued_at < now() - interval '30 days';
  DELETE FROM pgmq.a_order_events_dlq WHERE archived_at < now() - interval '30 days';
  DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days';

  DELETE FROM auth.users u
   WHERE u.is_anonymous
     AND u.created_at < now() - interval '30 days'
     AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.user_id = u.id)
     AND NOT EXISTS (
       SELECT 1 FROM auth.sessions s
        WHERE s.user_id = u.id
          AND coalesce(s.refreshed_at AT TIME ZONE 'UTC', s.created_at) > now() - interval '30 days'
     );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.purge_expired_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_data() TO service_role;

COMMIT;
