-- Comprueba que public.shipments salió de supabase_realtime tras revertir 20261221160000_realtime_shipments.sql.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'shipments'
  ) THEN
    RAISE EXCEPTION 'public.shipments sigue en supabase_realtime tras el rollback';
  END IF;
END $$;
