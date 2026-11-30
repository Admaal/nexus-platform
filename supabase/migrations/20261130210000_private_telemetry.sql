-- Telemetría visible solo para quien conoce el tracking_id (ADR 0007).
-- La tabla deja de ser legible: cada posición se publica por Broadcast en el canal privado
-- telemetry:<truck_id>. Los clientes pueden recibir en ese canal, nunca publicar.
-- Vuelta atrás: supabase/rollbacks/20261130210000_private_telemetry.sql

-- ========== La tabla solo la usa el servidor ==========
DROP POLICY IF EXISTS "Permitir lectura publica de telemetria" ON public.telemetry;
REVOKE ALL ON public.telemetry FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication_tables
              WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'telemetry') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.telemetry;
  END IF;
END
$$;

-- ========== Publicar cada posición en el canal de su camión ==========
CREATE OR REPLACE FUNCTION public.broadcast_telemetry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM realtime.send(
    jsonb_build_object('truck_id', NEW.truck_id, 'lat', NEW.lat, 'lon', NEW.lon, 'is_deviated', NEW.is_deviated),
    'position',
    'telemetry:' || NEW.truck_id,
    true -- canal privado
  );
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.broadcast_telemetry() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_broadcast_telemetry ON public.telemetry;
CREATE TRIGGER trigger_broadcast_telemetry
  AFTER INSERT ON public.telemetry
  FOR EACH ROW
  EXECUTE FUNCTION public.broadcast_telemetry();

-- ========== Autorización del canal: solo recibir, y solo el canal al que se está unido ==========
-- Conocer el nombre del canal (el UUID del pedido) es la capacidad, como en get_shipment.
-- Sin política de INSERT, un cliente no puede emitir posiciones.
DROP POLICY IF EXISTS "Recibir posiciones por canal" ON realtime.messages;
CREATE POLICY "Recibir posiciones por canal"
  ON realtime.messages FOR SELECT
  TO anon, authenticated
  USING (
    extension = 'broadcast'
    AND topic = (SELECT realtime.topic())
    AND starts_with(topic, 'telemetry:')
  );

-- Guarda contra deriva: una política creada a mano en el proyecto remoto detiene el despliegue.
DO $$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(schemaname || '.' || tablename || ': ' || policyname, ', ') INTO v_left
    FROM pg_policies
   WHERE (schemaname = 'public' AND tablename = 'telemetry')
      OR (schemaname = 'realtime' AND tablename = 'messages' AND policyname <> 'Recibir posiciones por canal');

  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'Políticas inesperadas: %', v_left;
  END IF;
END
$$;
