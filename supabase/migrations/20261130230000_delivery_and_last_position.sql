-- Entrega decidida por el servidor y última posición de un envío (ADR 0010).
-- Solo añade, salvo un REVOKE de escritura en shipments que los clientes no usaban.
-- Vuelta atrás: supabase/rollbacks/20261130230000_delivery_and_last_position.sql

-- Solo el servidor (worker y trigger) cambia el estado de un envío.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.shipments FROM anon, authenticated;

-- Orden de llegada, fijado por el servidor: "timestamp" lo manda el cliente.
ALTER TABLE public.telemetry ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();
CREATE INDEX IF NOT EXISTS idx_telemetry_truck_received ON public.telemetry (truck_id, received_at DESC);

-- ========== Una posición a 500 m o menos del final de la ruta entrega el envío ==========
CREATE OR REPLACE FUNCTION public.mark_shipment_delivered()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
-- PostGIS puede estar en extensions o en public según el proyecto: se resuelve por search_path.
SET search_path = public, extensions
AS $$
BEGIN
  -- El camión de demo no es un pedido: no tiene envío.
  IF NEW.truck_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;

  UPDATE public.shipments s
     SET status = 'DELIVERED'
    FROM public.routes r
   WHERE s.order_id = NEW.truck_id::uuid
     AND s.status = 'IN_TRANSIT'
     AND r.id = 'toledo-peligros'
     AND ST_DWithin(
       ST_SetSRID(ST_Point(NEW.lon, NEW.lat), 4326)::geography,
       ST_EndPoint(r.path::geometry)::geography,
       500
     );
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.mark_shipment_delivered() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_mark_shipment_delivered ON public.telemetry;
CREATE TRIGGER trigger_mark_shipment_delivered
  AFTER INSERT ON public.telemetry
  FOR EACH ROW
  EXECUTE FUNCTION public.mark_shipment_delivered();

-- ========== Entregado es final: un reintento del worker no lo devuelve a IN_TRANSIT ==========
CREATE OR REPLACE FUNCTION public.keep_shipment_delivered()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RETURN NULL; -- descarta el cambio sin error
END;
$$;

REVOKE EXECUTE ON FUNCTION public.keep_shipment_delivered() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_keep_shipment_delivered ON public.shipments;
CREATE TRIGGER trigger_keep_shipment_delivered
  BEFORE UPDATE ON public.shipments
  FOR EACH ROW
  WHEN (OLD.status = 'DELIVERED' AND NEW.status IS DISTINCT FROM 'DELIVERED')
  EXECUTE FUNCTION public.keep_shipment_delivered();

-- ========== Última posición: misma capacidad que get_shipment (el tracking_id) ==========
CREATE OR REPLACE FUNCTION public.get_last_position(p_tracking_id uuid)
RETURNS TABLE (lat double precision, lon double precision)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT t.lat, t.lon
    FROM public.telemetry t
   WHERE t.truck_id = p_tracking_id::text
     AND EXISTS (SELECT 1 FROM public.shipments s WHERE s.order_id = p_tracking_id)
   ORDER BY t.received_at DESC, t."timestamp" DESC
   LIMIT 1;
$$;

REVOKE EXECUTE ON FUNCTION public.get_last_position(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_last_position(uuid) TO anon, authenticated;
