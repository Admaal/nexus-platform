-- Revierte 20261221140000_db_hardening_2.sql al estado de 20261221100000_db_hardening.sql.
BEGIN;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'order-worker-sweep';
SELECT cron.schedule('order-worker-sweep', '* * * * *', $cron$SELECT public.kick_order_worker()$cron$);
DROP FUNCTION IF EXISTS public.sweep_order_worker();

CREATE OR REPLACE FUNCTION public.kick_order_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, vault
AS $$
DECLARE
  v_key text;
  v_url text;
BEGIN
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'ORDER_WORKER_SECRET' LIMIT 1;
  SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'ORDER_WORKER_URL' LIMIT 1;

  IF coalesce(v_key, '') = '' OR coalesce(v_url, '') = '' THEN
    RAISE NOTICE 'ORDER_WORKER_SECRET u ORDER_WORKER_URL ausentes en Vault: el worker se despertara con el barrido de pg_cron';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := v_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-API-Key', v_key),
    body := '{}'::jsonb
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.kick_order_worker() FROM PUBLIC, anon, authenticated;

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
REVOKE EXECUTE ON FUNCTION public.worker_dead_letter(bigint, jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.worker_dead_letter(bigint, jsonb, text, text) TO service_role;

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
    IF v_payment_id IS NULL THEN
      RETURN 'duplicate';
    END IF;
    UPDATE public.orders SET status = 'PENDING', failure_reason = NULL WHERE id = p_order_id;
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id AND status = 'proposed';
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

CREATE OR REPLACE FUNCTION public.cancel_order_internal(p_order_id uuid, p_traceparent text)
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
    PERFORM public.request_refund(v_payment_id, 'USER_CANCELLED', p_traceparent);
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cancel_order_internal(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.confirm_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id uuid;
  v_proposal public.agent_proposals%ROWTYPE;
  v_refund int;
  v_result text;
BEGIN
  SELECT order_id INTO v_order_id FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = auth.uid();
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;

  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;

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

  SELECT coalesce((SELECT amount_minor FROM public.payments WHERE order_id = v_proposal.order_id AND status = 'succeeded'), 0)
    INTO v_refund;
  IF v_refund <> v_proposal.refund_minor THEN
    UPDATE public.agent_proposals SET refund_minor = v_refund WHERE id = v_proposal.id;
    v_proposal.refund_minor := v_refund;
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
REVOKE EXECUTE ON FUNCTION public.confirm_agent_proposal(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_agent_proposal(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.purge_expired_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  DELETE FROM public.orders WHERE created_at < now() - interval '30 days';
  DELETE FROM public.stripe_events WHERE received_at < now() - interval '30 days';
  DELETE FROM public.telemetry
   WHERE "timestamp" < now() - interval '7 days'
      OR "timestamp" > now() + interval '1 day'
      OR received_at < now() - interval '7 days';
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

CREATE OR REPLACE FUNCTION public.purge_agent_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.agent_turns WHERE created_at < now() - interval '30 days';
  DELETE FROM public.agent_proposals WHERE created_at < now() - interval '30 days';
  DELETE FROM public.agent_chats WHERE created_at < now() - interval '30 days';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.purge_agent_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_agent_data() TO service_role;

DROP POLICY IF EXISTS "Permitir leer propios pedidos" ON public.orders;
CREATE POLICY "Permitir leer propios pedidos"
  ON public.orders FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Leer envios de los propios pedidos" ON public.shipments;
CREATE POLICY "Leer envios de los propios pedidos"
  ON public.shipments FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = shipments.order_id AND o.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Leer pasos de los propios pedidos" ON public.order_event_steps;
CREATE POLICY "Leer pasos de los propios pedidos"
  ON public.order_event_steps FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = order_event_steps.order_id AND o.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "payments_select_own" ON public.payments;
CREATE POLICY "payments_select_own"
  ON public.payments FOR SELECT
  TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = payments.order_id AND o.user_id = auth.uid()));

DROP POLICY IF EXISTS "refunds_select_own" ON public.refunds;
CREATE POLICY "refunds_select_own"
  ON public.refunds FOR SELECT
  TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = refunds.order_id AND o.user_id = auth.uid()));

DROP POLICY IF EXISTS "agent_proposals_select_own" ON public.agent_proposals;
CREATE POLICY "agent_proposals_select_own"
  ON public.agent_proposals FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

COMMIT;
