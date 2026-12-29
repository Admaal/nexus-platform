DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'idx_invoice_purge_next_retry'
      AND indexdef LIKE '%WHERE%'
  ) THEN
    RAISE EXCEPTION 'idx_invoice_purge_next_retry debería volver a ser índice no parcial';
  END IF;

  IF pg_get_functiondef('public.sweep_order_worker()'::regprocedure) LIKE '%attempts < 10%' THEN
    RAISE EXCEPTION 'sweep_order_worker no se revirtió al estado de db_hardening_4';
  END IF;
END;
$$;
