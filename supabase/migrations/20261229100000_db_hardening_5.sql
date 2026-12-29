-- Auditoría v3 PR 1 (db_hardening_5):
--   DB-M1: evitar bucle infinito cada minuto en sweep_order_worker() cuando una ruta agota 10 intentos
--          en invoice_purge_queue, hacer parcial idx_invoice_purge_next_retry y purgar filas agotadas >30 d.
-- Reversión: supabase/rollbacks/20261229100000_db_hardening_5.down.sql

-- 1. Índice parcial alineado con el predicado del sweep y del worker (attempts < 10)
DROP INDEX IF EXISTS public.idx_invoice_purge_next_retry;
CREATE INDEX idx_invoice_purge_next_retry
  ON public.invoice_purge_queue (next_retry_at)
  WHERE attempts < 10;

-- 2. sweep_order_worker(): solo despierta por filas con reintentos disponibles (attempts < 10)
CREATE OR REPLACE FUNCTION public.sweep_order_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pgmq.q_order_events WHERE vt <= now() LIMIT 1)
     OR EXISTS (
       SELECT 1 FROM public.invoice_purge_queue
        WHERE next_retry_at <= now() AND attempts < 10
        LIMIT 1
     )
  THEN
    PERFORM public.kick_order_worker();
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.sweep_order_worker() FROM PUBLIC, anon, authenticated, service_role;

-- 3. purge_expired_data(): retención de filas agotadas (attempts >= 10) tras 30 días
CREATE OR REPLACE FUNCTION public.purge_expired_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  DELETE FROM public.orders o
   WHERE o.created_at < now() - interval '30 days'
     AND o.status <> 'REFUNDING'
     AND NOT EXISTS (
       SELECT 1 FROM public.refunds r
        WHERE r.order_id = o.id AND r.status = 'pending'
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.agent_proposals ap
        WHERE ap.order_id = o.id AND ap.status = 'awaiting_approval'
     );

  DELETE FROM public.stripe_events se
   WHERE se.received_at < now() - interval '30 days'
     AND (
       se.order_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.id = se.order_id)
     );

  DELETE FROM public.invoice_purge_queue
   WHERE attempts >= 10
     AND next_retry_at < now() - interval '30 days';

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
