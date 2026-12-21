-- Falla si la reversión deja rastro de 20261221140000_db_hardening_2.sql.
DO $$
BEGIN
  IF EXISTS (
       SELECT 1 FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'sweep_order_worker'
     )
     OR EXISTS (
       SELECT 1 FROM cron.job
        WHERE jobname = 'order-worker-sweep' AND command LIKE '%sweep_order_worker%'
     )
     OR pg_get_functiondef('public.confirm_order_payment(text,uuid,text,text,integer,text)'::regprocedure) LIKE '%INVALID_PAYMENT_AMOUNT%'
     OR pg_get_functiondef('public.worker_dead_letter(bigint,jsonb,text,text)'::regprocedure) LIKE '%v_archived%'
     OR pg_get_functiondef('public.purge_agent_data()'::regprocedure) LIKE '%awaiting_approval%'
     OR pg_get_functiondef('public.kick_order_worker()'::regprocedure) LIKE '%timeout_milliseconds%'
  THEN
    RAISE EXCEPTION 'La reversion de db_hardening_2 esta incompleta';
  END IF;
END
$$;
