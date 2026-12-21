-- Vuelta atrás de 20261130230000_delivery_and_last_position. Requiere desplegar también el panel
-- anterior. Los envíos ya marcados DELIVERED se quedan así.
-- En un proyecto remoto, después: supabase migration repair --status reverted 20261130230000

BEGIN;

DROP FUNCTION IF EXISTS public.get_last_position(uuid);
DROP TRIGGER IF EXISTS trigger_keep_shipment_delivered ON public.shipments;
DROP FUNCTION IF EXISTS public.keep_shipment_delivered();
DROP TRIGGER IF EXISTS trigger_mark_shipment_delivered ON public.telemetry;
DROP FUNCTION IF EXISTS public.mark_shipment_delivered();
DROP INDEX IF EXISTS public.idx_telemetry_truck_received;
ALTER TABLE public.telemetry DROP COLUMN IF EXISTS received_at;
GRANT INSERT, UPDATE, DELETE ON public.shipments TO anon, authenticated;

COMMIT;
