BEGIN;
SELECT plan(12);

-- Fixtures: dos camiones (dos tracking_id), insertados como lo hace telemetry-ingest.
SET LOCAL ROLE service_role;
INSERT INTO public.telemetry (truck_id, lat, lon)
VALUES
  ('cccccccc-0000-0000-0000-00000000000a', 39.86, -4.02),
  ('cccccccc-0000-0000-0000-00000000000b', 37.23, -3.63);
RESET ROLE;

-- Un mensaje privado ajeno a la telemetría: la política no debe abrirlo.
SELECT realtime.send('{}'::jsonb, 'position', 'otro:privado', true);

-- ===== la tabla no se lee ni se escribe =====
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT truck_id FROM public.telemetry$$, '42501', NULL, 'anon no puede listar telemetry');
SELECT throws_ok(
  $$INSERT INTO public.telemetry (truck_id, lat, lon) VALUES ('x', 1, 1)$$,
  '42501', NULL, 'anon no puede insertar telemetry');
SELECT throws_ok($$TRUNCATE public.telemetry$$, '42501', NULL, 'anon no puede vaciar telemetry');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT truck_id FROM public.telemetry$$, '42501', NULL, 'authenticated no puede listar telemetry');
RESET ROLE;

SELECT is_empty(
  $$SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'telemetry'$$,
  'telemetry sin políticas');
SELECT is_empty(
  $$SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'telemetry'$$,
  'telemetry fuera de supabase_realtime');

-- ===== cada inserción se publica en el canal privado de su camión =====
SELECT results_eq(
  $$SELECT event, private, payload->>'truck_id', (payload->>'lat')::float8, (payload->>'lon')::float8,
           (payload->>'is_deviated') IS NOT NULL
      FROM realtime.messages
     WHERE topic = 'telemetry:cccccccc-0000-0000-0000-00000000000a' AND extension = 'broadcast'$$,
  $$VALUES ('position'::text, true, 'cccccccc-0000-0000-0000-00000000000a'::text, 39.86::float8, -4.02::float8, true)$$,
  'insertar telemetry publica en el canal privado de su camión');

-- ===== quien está en un canal solo ve ese canal =====
-- realtime.topic() lee este ajuste; Realtime lo fija al autorizar cada suscripción.
SELECT set_config('realtime.topic', 'telemetry:cccccccc-0000-0000-0000-00000000000a', true);
SET LOCAL ROLE anon;
CREATE TEMP TABLE visto_a AS SELECT topic FROM realtime.messages;
SELECT throws_ok(
  $$INSERT INTO realtime.messages (topic, extension, event, payload, private)
    VALUES ('telemetry:cccccccc-0000-0000-0000-00000000000a', 'broadcast', 'position', '{}'::jsonb, true)$$,
  '42501', NULL, 'anon no puede publicar en el canal');
RESET ROLE;

SELECT set_config('realtime.topic', 'telemetry:cccccccc-0000-0000-0000-00000000000b', true);
SET LOCAL ROLE authenticated;
CREATE TEMP TABLE visto_b AS SELECT topic FROM realtime.messages;
SELECT throws_ok(
  $$INSERT INTO realtime.messages (topic, extension, event, payload, private)
    VALUES ('telemetry:cccccccc-0000-0000-0000-00000000000b', 'broadcast', 'position', '{}'::jsonb, true)$$,
  '42501', NULL, 'authenticated no puede publicar en el canal');
RESET ROLE;

SELECT set_config('realtime.topic', 'otro:privado', true);
SET LOCAL ROLE anon;
CREATE TEMP TABLE visto_otro AS SELECT topic FROM realtime.messages;
RESET ROLE;

SELECT results_eq(
  'SELECT topic::text FROM visto_a',
  $$VALUES ('telemetry:cccccccc-0000-0000-0000-00000000000a'::text)$$,
  'anon en el canal de A solo ve el de A');
SELECT results_eq(
  'SELECT topic::text FROM visto_b',
  $$VALUES ('telemetry:cccccccc-0000-0000-0000-00000000000b'::text)$$,
  'en el canal de B solo se ve el de B');
SELECT is_empty('SELECT topic FROM visto_otro', 'la política no abre canales que no son de telemetría');

SELECT * FROM finish();
ROLLBACK;
