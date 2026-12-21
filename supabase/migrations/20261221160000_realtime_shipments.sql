-- Publica public.shipments en supabase_realtime (con RLS propia por usuario) para reflejar DELIVERED en vivo.
-- Reversión: supabase/rollbacks/20261221160000_realtime_shipments.down.sql
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'shipments'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.shipments;
  END IF;
END $$;
