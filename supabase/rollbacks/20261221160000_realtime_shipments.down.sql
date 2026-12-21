-- Revierte 20261221160000_realtime_shipments.sql.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'shipments'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.shipments;
  END IF;
END $$;
