-- Falla si la reversión deja rastro de 20261225100000_db_hardening_3.sql.
DO $$
BEGIN
  IF to_regprocedure('public.active_user_id()') IS NOT NULL
     OR to_regprocedure('public.expire_unpaid_orders()') IS NOT NULL
     OR to_regprocedure('public.cancel_order_internal(uuid,text,uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'expire-unpaid-orders')
     OR to_regclass('public.idx_telemetry_received_at') IS NOT NULL
     OR to_regclass('public.idx_telemetry_rate_bucket') IS NOT NULL
     OR to_regclass('pgmq.idx_q_order_events_order_id') IS NOT NULL
     OR to_regclass('public.worker_heartbeat') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'worker_heartbeat'
          AND policyname = 'deny_worker_heartbeat_access'
     )
     OR has_table_privilege('anon', 'public.orders', 'SELECT')
     OR pg_get_functiondef('public.check_route_deviation()'::regprocedure) LIKE '%extensions.ST_%'
     OR EXISTS (
       SELECT 1 FROM pg_constraint
        WHERE conname IN (
          'telemetry_lat_check',
          'telemetry_lon_check',
          'agent_chats_turns_check',
          'orders_redrive_count_check',
          'payments_provider_ref_nonempty',
          'stripe_events_event_id_nonempty'
        )
     )
     OR EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'invoice_purge_queue'
          AND column_name IN ('attempts', 'next_retry_at')
     )
     OR NOT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'quantity'
     )
     OR pg_get_functiondef('public.purge_expired_data()'::regprocedure) LIKE '%awaiting_approval%'
  THEN
    RAISE EXCEPTION 'La reversion de db_hardening_3 esta incompleta';
  END IF;
END
$$;
