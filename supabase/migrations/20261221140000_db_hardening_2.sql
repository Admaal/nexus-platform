-- Bloque 5A: poison-pill/DLQ en worker_dead_letter, protección de reembolsos/aprobaciones en retención,
-- cierre de propuestas abiertas al cancelar, validación pre-aprobación >200 €, guardas en confirm_order_payment,
-- sweep condicional con timeout 15 s y optimización auth_rls_initplan en las 6 políticas RLS.
-- Reversión: supabase/rollbacks/20261221140000_db_hardening_2.down.sql

-- ========== 1. worker_dead_letter: archivar antes de DLQ + validar UUID sin 22P02 ==========
CREATE OR REPLACE FUNCTION public.worker_dead_letter(p_msg_id bigint, p_payload jsonb, p_reason text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
DECLARE
  v_archived boolean;
  v_order_id_text text := p_payload->>'order_id';
BEGIN
  -- Archivar primero evita duplicar en DLQ ante entregas concurrentes o msg_id ya procesado.
  SELECT pgmq.archive('order_events', p_msg_id) INTO v_archived;
  IF NOT coalesce(v_archived, false) THEN
    RETURN;
  END IF;

  PERFORM pgmq.send('order_events_dlq', coalesce(p_payload, '{}'::jsonb) || jsonb_build_object(
    'dlq_reason', p_reason,
    'error', p_error,
    'failed_at', now()
  ));

  IF coalesce(p_payload->>'type', 'order.created') = 'order.created'
     AND v_order_id_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    UPDATE public.orders
       SET status = 'FAILED', failure_reason = p_reason || ': ' || p_error
     WHERE id = v_order_id_text::uuid AND status IN ('PENDING', 'PROCESSING', 'FAILED');
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.worker_dead_letter(bigint, jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.worker_dead_letter(bigint, jsonb, text, text) TO service_role;

-- ========== 2. confirm_order_payment: incluir FAILED en pagados + validar NULL / <= 0 ==========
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
  IF p_amount_minor IS NULL OR p_amount_minor <= 0 THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_AMOUNT' USING ERRCODE = '22023';
  END IF;
  IF p_currency IS NULL OR btrim(p_currency) = '' THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_CURRENCY' USING ERRCODE = '22023';
  END IF;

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
    WHEN v_order.status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN
      CASE WHEN EXISTS (SELECT 1 FROM public.payments
                         WHERE order_id = p_order_id AND provider = p_provider AND provider_ref = p_provider_ref)
           THEN 'duplicate' ELSE 'already-paid' END
    WHEN v_order.status <> 'AWAITING_PAYMENT' THEN 'not-payable'
    WHEN lower(p_currency) IS DISTINCT FROM 'eur' THEN 'currency-mismatch'
    WHEN p_amount_minor IS DISTINCT FROM round(v_order.total * 100)::integer THEN 'amount-mismatch'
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
    -- Si (provider, provider_ref) ya existía en payments, no se despacha el pedido sin cobro nuevo.
    IF v_payment_id IS NULL THEN
      RETURN 'duplicate';
    END IF;
    UPDATE public.orders SET status = 'PENDING', failure_reason = NULL WHERE id = p_order_id;
    -- Cualquier propuesta abierta antes de pagar tenía refund_minor=0: caduca al pasar a pagado.
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id AND status = 'proposed';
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

-- ========== 3. cancel_order_internal: cerrar propuestas abiertas al cancelar el pedido ==========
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
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id AND status IN ('proposed', 'awaiting_approval');
  ELSIF v_decision = 'cancel-and-refund' THEN
    UPDATE public.orders SET status = 'REFUNDING', failure_reason = 'USER_CANCELLED' WHERE id = p_order_id;
    UPDATE public.shipments SET status = 'CANCELLED' WHERE order_id = p_order_id;
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id AND status IN ('proposed', 'awaiting_approval');
    PERFORM public.request_refund(v_payment_id, 'USER_CANCELLED', p_traceparent);
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cancel_order_internal(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- ========== 4. confirm_agent_proposal: validar pedido/envío antes de pasar a awaiting_approval ==========
CREATE OR REPLACE FUNCTION public.confirm_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id uuid;
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_proposal public.agent_proposals%ROWTYPE;
  v_refund int;
  v_result text;
BEGIN
  SELECT order_id INTO v_order_id FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = auth.uid();
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;

  -- Orden canónico de locks: orders -> shipments -> agent_proposals (evita deadlock AB-BA).
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT status INTO v_shipment FROM public.shipments WHERE order_id = v_order_id FOR UPDATE;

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

  -- Recalcula el reembolso real desde payments: ninguna propuesta desactualizada salta el umbral >200 €.
  SELECT coalesce((SELECT amount_minor FROM public.payments WHERE order_id = v_proposal.order_id AND status = 'succeeded'), 0)
    INTO v_refund;
  IF v_refund <> v_proposal.refund_minor THEN
    UPDATE public.agent_proposals SET refund_minor = v_refund WHERE id = v_proposal.id;
    v_proposal.refund_minor := v_refund;
  END IF;

  -- Si el pedido ya no es cancelable, no entra en la cola de aprobación del operador.
  IF v_order.id IS NULL OR v_order.user_id IS DISTINCT FROM auth.uid() THEN
    v_result := 'order-not-found';
  ELSIF v_order.status IN ('CANCELLED', 'REFUNDING', 'REFUNDED') THEN
    v_result := 'already-cancelled';
  ELSIF v_order.status NOT IN ('AWAITING_PAYMENT', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN
    v_result := 'not-cancellable';
  ELSIF v_order.status <> 'AWAITING_PAYMENT' AND v_shipment = 'DELIVERED' THEN
    v_result := 'too-late';
  ELSIF v_proposal.refund_minor > 20000 THEN
    UPDATE public.agent_proposals SET status = 'awaiting_approval', awaiting_since = now() WHERE id = v_proposal.id;
    RETURN 'awaiting-approval';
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

-- ========== 5. Retención: proteger reembolsos pendientes y propuestas en espera de operador ==========
CREATE OR REPLACE FUNCTION public.purge_expired_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  -- Pedidos: 30 dias, preservando los que tienen un reembolso en curso o pendiente.
  DELETE FROM public.orders o
   WHERE o.created_at < now() - interval '30 days'
     AND o.status <> 'REFUNDING'
     AND NOT EXISTS (
       SELECT 1 FROM public.refunds r
        WHERE r.order_id = o.id AND r.status = 'pending'
     );

  -- Eventos de Stripe: 30 dias.
  DELETE FROM public.stripe_events WHERE received_at < now() - interval '30 days';

  -- Telemetria: 7 dias (por reloj del servidor y reloj del cliente; lo futuro tambien se va).
  DELETE FROM public.telemetry
   WHERE "timestamp" < now() - interval '7 days'
      OR "timestamp" > now() + interval '1 day'
      OR received_at < now() - interval '7 days';

  DELETE FROM pgmq.a_order_events WHERE archived_at < now() - interval '7 days';
  DELETE FROM pgmq.q_order_events_dlq WHERE enqueued_at < now() - interval '30 days';
  DELETE FROM pgmq.a_order_events_dlq WHERE archived_at < now() - interval '30 days';
  DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days';

  -- Usuarios anonimos de mas de 30 dias, sin pedidos y sin sesion usada en ese plazo.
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
  DELETE FROM public.agent_proposals
   WHERE created_at < now() - interval '30 days'
     AND status <> 'awaiting_approval';
  DELETE FROM public.agent_chats WHERE created_at < now() - interval '30 days';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.purge_agent_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_agent_data() TO service_role;

-- ========== 6. kick_order_worker (timeout 15 s) y sweep condicional (sin llamadas en vacío) ==========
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
    RAISE NOTICE 'ORDER_WORKER_SECRET u ORDER_WORKER_URL ausentes en Vault: el worker no se puede despertar';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := v_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-API-Key', v_key),
    body := '{}'::jsonb,
    timeout_milliseconds := 15000
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.kick_order_worker() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sweep_order_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pgmq.q_order_events WHERE vt <= now() LIMIT 1)
     OR EXISTS (SELECT 1 FROM public.invoice_purge_queue LIMIT 1)
  THEN
    PERFORM public.kick_order_worker();
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.sweep_order_worker() FROM PUBLIC, anon, authenticated;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'order-worker-sweep';
SELECT cron.schedule('order-worker-sweep', '* * * * *', $cron$SELECT public.sweep_order_worker()$cron$);

-- ========== 7. Políticas RLS: (select auth.uid()) para evitar reevaluación por fila (auth_rls_initplan) ==========
DROP POLICY IF EXISTS "Permitir leer propios pedidos" ON public.orders;
CREATE POLICY "Permitir leer propios pedidos"
  ON public.orders FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "Leer envios de los propios pedidos" ON public.shipments;
CREATE POLICY "Leer envios de los propios pedidos"
  ON public.shipments FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = shipments.order_id AND o.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "Leer pasos de los propios pedidos" ON public.order_event_steps;
CREATE POLICY "Leer pasos de los propios pedidos"
  ON public.order_event_steps FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = order_event_steps.order_id AND o.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "payments_select_own" ON public.payments;
CREATE POLICY "payments_select_own"
  ON public.payments FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = payments.order_id AND o.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "refunds_select_own" ON public.refunds;
CREATE POLICY "refunds_select_own"
  ON public.refunds FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = refunds.order_id AND o.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "agent_proposals_select_own" ON public.agent_proposals;
CREATE POLICY "agent_proposals_select_own"
  ON public.agent_proposals FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));
