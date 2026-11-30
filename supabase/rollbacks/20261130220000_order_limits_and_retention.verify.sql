-- Falla si la reversion deja algo de la migracion de limites y retencion.
DO $$
BEGIN
  IF to_regprocedure('public.purge_expired_data()') IS NOT NULL
     OR to_regclass('public.invoice_purge_queue') IS NOT NULL
     OR EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'data-retention')
     OR EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'redrive_count')
     OR pg_get_functiondef('public.place_order(jsonb,text,text,text)'::regprocedure) LIKE '%RATE_LIMITED%'
  THEN
    RAISE EXCEPTION 'La reversion esta incompleta';
  END IF;
END
$$;
