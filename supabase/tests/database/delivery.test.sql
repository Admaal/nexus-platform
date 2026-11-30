BEGIN;
SELECT plan(14);

-- Dos pedidos (el trigger de orders crea su envío en PENDING) y un tercero sin telemetría.
INSERT INTO public.orders (id, customer_email, total, items) VALUES
  ('dddddddd-0000-0000-0000-00000000000a', 'a@example.com', 1, '[]'),
  ('dddddddd-0000-0000-0000-00000000000b', 'b@example.com', 1, '[]'),
  ('dddddddd-0000-0000-0000-00000000000c', 'c@example.com', 1, '[]');

-- Destino: último punto de la ruta toledo-peligros (-3.628562, 37.230510).
-- Un envío que aún no salió no se entrega (AC-05).
SET LOCAL ROLE service_role;
INSERT INTO public.telemetry (truck_id, lat, lon)
VALUES ('dddddddd-0000-0000-0000-00000000000c', 37.230510, -3.628562);
RESET ROLE;
SELECT is(
  (SELECT status FROM public.shipments WHERE order_id = 'dddddddd-0000-0000-0000-00000000000c'),
  'PENDING', 'AC-05: un envío PENDING en destino no cambia');

UPDATE public.shipments SET status = 'IN_TRANSIT'
 WHERE order_id IN ('dddddddd-0000-0000-0000-00000000000a', 'dddddddd-0000-0000-0000-00000000000b');

-- A unos 1,7 km del destino (penúltimo punto de la ruta).
SET LOCAL ROLE service_role;
INSERT INTO public.telemetry (truck_id, lat, lon)
VALUES ('dddddddd-0000-0000-0000-00000000000a', 37.236325, -3.646333);
RESET ROLE;
SELECT is(
  (SELECT status FROM public.shipments WHERE order_id = 'dddddddd-0000-0000-0000-00000000000a'),
  'IN_TRANSIT', 'AC-05: lejos del destino sigue en tránsito');

-- A unos 300 m del destino. El camión de demo, que no tiene envío, no rompe la ingesta.
SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$INSERT INTO public.telemetry (truck_id, lat, lon) VALUES ('demo-truck-1', 37.230510, -3.628562)$$,
  'un camión sin envío no rompe la ingesta');
INSERT INTO public.telemetry (truck_id, lat, lon)
VALUES ('dddddddd-0000-0000-0000-00000000000a', 37.233200, -3.628562);
RESET ROLE;
SELECT is(
  (SELECT status FROM public.shipments WHERE order_id = 'dddddddd-0000-0000-0000-00000000000a'),
  'DELIVERED', 'AC-04: a menos de 500 m del destino se entrega');
SELECT is(
  (SELECT status FROM public.shipments WHERE order_id = 'dddddddd-0000-0000-0000-00000000000b'),
  'IN_TRANSIT', 'AC-04: solo se entrega el envío del camión que llega');

-- Reintento del paso de envío del worker: no devuelve a IN_TRANSIT (AC-06).
SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$UPDATE public.shipments SET status = 'IN_TRANSIT' WHERE order_id = 'dddddddd-0000-0000-0000-00000000000a'$$,
  'AC-06: el reintento del worker no falla');
RESET ROLE;
-- Se mira antes de otra posición: una en destino volvería a entregarlo y ocultaría el fallo.
SELECT is(
  (SELECT status FROM public.shipments WHERE order_id = 'dddddddd-0000-0000-0000-00000000000a'),
  'DELIVERED', 'AC-06: el reintento no lo devuelve a IN_TRANSIT');
SET LOCAL ROLE service_role;
INSERT INTO public.telemetry (truck_id, lat, lon)
VALUES ('dddddddd-0000-0000-0000-00000000000a', 37.230510, -3.628562);
RESET ROLE;
SELECT is(
  (SELECT status FROM public.shipments WHERE order_id = 'dddddddd-0000-0000-0000-00000000000a'),
  'DELIVERED', 'AC-06: y sigue entregado tras otra posición');

-- ===== Última posición (AC-13): la última en llegar, diga lo que diga el reloj del cliente =====
SET LOCAL ROLE service_role;
INSERT INTO public.telemetry (truck_id, lat, lon, "timestamp")
VALUES ('dddddddd-0000-0000-0000-00000000000b', 39.0, -4.0, now() + interval '1 day');
INSERT INTO public.telemetry (truck_id, lat, lon)
VALUES ('dddddddd-0000-0000-0000-00000000000b', 38.5, -4.3);
RESET ROLE;

SET LOCAL ROLE anon;
SELECT results_eq(
  $$SELECT lat, lon FROM public.get_last_position('dddddddd-0000-0000-0000-00000000000b')$$,
  $$VALUES (38.5::float8, -4.3::float8)$$,
  'AC-13: anon con el tracking_id lee solo la última posición de ese envío');
SELECT results_eq(
  $$SELECT lat, lon FROM public.get_last_position('dddddddd-0000-0000-0000-00000000000a')$$,
  $$VALUES (37.230510::float8, -3.628562::float8)$$,
  'AC-13: cada tracking_id da la suya');
SELECT is_empty(
  $$SELECT * FROM public.get_last_position('dddddddd-0000-0000-0000-0000000000ff')$$,
  'AC-13: un id sin envío no devuelve nada');
SELECT throws_ok($$SELECT lat FROM public.telemetry$$, '42501', NULL, 'AC-13: anon sigue sin leer telemetry');
SELECT throws_ok(
  $$UPDATE public.shipments SET status = 'DELIVERED'$$,
  '42501', NULL, 'anon no puede marcar entregas');
RESET ROLE;

SELECT function_privs_are(
  'public', 'mark_shipment_delivered', ARRAY[]::text[], 'anon', ARRAY[]::text[],
  'anon no puede ejecutar la función de entrega');

SELECT * FROM finish();
ROLLBACK;
