-- Falla si la reversión deja rastro de 20261221100000_db_hardening.sql.
DO $$
BEGIN
  IF EXISTS (
       SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_stripe_events_order_id',
            'idx_stripe_events_received_at',
            'idx_payments_order_id',
            'idx_agent_proposals_order_id',
            'idx_agent_proposals_decided_by',
            'idx_agent_proposals_created_at',
            'idx_agent_turns_chat_id',
            'idx_agent_chats_created_at'
          )
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'idx_telemetry_truck_id'
     )
     OR pg_get_functiondef('public.complete_refund(uuid,text)'::regprocedure) LIKE '%INVALID_PROVIDER_REFUND_ID%'
     OR pg_get_functiondef('public.is_operator()'::regprocedure) LIKE '%banned_until%'
     OR pg_get_functiondef('public.purge_expired_data()'::regprocedure) LIKE '%stripe_events%'
  THEN
    RAISE EXCEPTION 'La reversion de db_hardening esta incompleta';
  END IF;
END
$$;
