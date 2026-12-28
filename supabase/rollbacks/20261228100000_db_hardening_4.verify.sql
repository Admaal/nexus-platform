-- Falla si la reversión deja rastro de 20261228100000_db_hardening_4.sql.
DO $$
BEGIN
  IF has_function_privilege('authenticated', 'public.active_user_id()', 'EXECUTE')
     OR to_regclass('public.idx_orders_awaiting_created') IS NOT NULL
     OR to_regclass('public.idx_orders_awaiting_user') IS NOT NULL
     OR to_regclass('public.idx_invoice_purge_next_retry') IS NOT NULL
     OR has_table_privilege('service_role', 'public.invoice_purge_queue', 'UPDATE')
     OR to_regprocedure('public.preserve_invoice_path_on_user_unlink()') IS NOT NULL
     OR to_regprocedure('public.confirm_order_payment(text,uuid,text,text,bigint,text)') IS NOT NULL
     OR to_regprocedure('public.confirm_order_payment(text,uuid,text,text,integer,text)') IS NULL
     OR to_regprocedure('public.cancel_order_internal(uuid)') IS NULL
     OR to_regprocedure('public.cancel_order_internal(uuid,text)') IS NULL
     OR EXISTS (
       SELECT 1 FROM pg_constraint
        WHERE conname IN (
          'products_price_scale_check',
          'orders_total_scale_check',
          'agent_turns_ip_hash_check',
          'refunds_succeeded_fields_check'
        )
     )
     OR EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (table_name, column_name) IN (
            ('payments', 'amount_minor'),
            ('refunds', 'amount_minor'),
            ('agent_proposals', 'refund_minor')
          )
          AND data_type <> 'integer'
     )
     OR EXISTS (
       SELECT 1 FROM pg_policies
        WHERE ((schemaname = 'public' AND tablename IN ('orders', 'shipments', 'order_event_steps', 'payments', 'refunds', 'agent_proposals'))
               OR (schemaname = 'storage' AND tablename = 'objects' AND policyname = 'Leer facturas propias'))
          AND qual LIKE '%active_user_id%'
     )
  THEN
    RAISE EXCEPTION 'La reversion de db_hardening_4 esta incompleta';
  END IF;
END
$$;
