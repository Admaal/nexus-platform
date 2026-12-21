-- Vuelta atrás de 20261130210000_private_telemetry. SOLO PARA EMERGENCIAS: vuelve a hacer pública
-- la lectura de telemetría, y con ella los ids de pedido. Requiere desplegar también el panel anterior.
-- En un proyecto remoto, después: supabase migration repair --status reverted 20261130210000

BEGIN;

DROP POLICY IF EXISTS "Recibir posiciones por canal" ON realtime.messages;
DROP TRIGGER IF EXISTS trigger_broadcast_telemetry ON public.telemetry;
DROP FUNCTION IF EXISTS public.broadcast_telemetry();

GRANT SELECT ON public.telemetry TO anon, authenticated;
CREATE POLICY "Permitir lectura publica de telemetria"
  ON public.telemetry FOR SELECT
  TO anon, authenticated
  USING (true);
ALTER PUBLICATION supabase_realtime ADD TABLE public.telemetry;

COMMIT;
