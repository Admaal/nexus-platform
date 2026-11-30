BEGIN;
SELECT plan(15);

SELECT has_function('public', 'purge_expired_data', 'existe purge_expired_data');
SELECT is(
  (SELECT count(*)::int FROM cron.job WHERE jobname = 'data-retention' AND command LIKE '%purge_expired_data%'),
  1, 'pg_cron la ejecuta cada dia');

DELETE FROM public.orders;
DELETE FROM public.telemetry;

-- ===== usuarios =====
INSERT INTO auth.users (id, instance_id, aud, role, email, is_anonymous, created_at)
VALUES
  ('d0000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', NULL, true, now() - interval '31 days'),
  ('d0000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', NULL, true, now() - interval '31 days'),
  ('d0000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', NULL, true, now() - interval '1 day'),
  ('d0000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fijo@test.local', false, now() - interval '90 days'),
  ('d0000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', NULL, true, now() - interval '31 days');

-- El 5 sigue activo: su sesion se refresco ayer.
INSERT INTO auth.sessions (id, user_id, created_at, refreshed_at)
VALUES (gen_random_uuid(), 'd0000000-0000-0000-0000-000000000005', now() - interval '31 days', (now() - interval '1 day') AT TIME ZONE 'UTC');

-- ===== pedidos: uno vencido (de 1) y uno reciente (de 2) =====
INSERT INTO public.orders (id, customer_email, customer_name, shipping_address, items, total, user_id, invoice_path, created_at)
VALUES
  ('e0000000-0000-0000-0000-000000000001', 'v@test.local', 'Viejo', 'Calle 1', '[]', 1,
   'd0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001/e0000000-0000-0000-0000-000000000001.pdf', now() - interval '31 days'),
  ('e0000000-0000-0000-0000-000000000002', 'n@test.local', 'Nuevo', 'Calle 1', '[]', 1,
   'd0000000-0000-0000-0000-000000000002', NULL, now() - interval '29 days');

INSERT INTO public.telemetry (truck_id, lat, lon, "timestamp")
VALUES
  ('vieja', 39.8, -4.0, now() - interval '8 days'),
  ('nueva', 39.8, -4.0, now() - interval '6 days'),
  ('futura', 39.8, -4.0, now() + interval '2 days');

INSERT INTO pgmq.a_order_events (msg_id, read_ct, enqueued_at, archived_at, vt, message)
VALUES
  (900001, 1, now() - interval '9 days', now() - interval '8 days', now(), '{"t":"viejo"}'),
  (900002, 1, now() - interval '2 days', now() - interval '1 day', now(), '{"t":"nuevo"}');
INSERT INTO pgmq.q_order_events_dlq (msg_id, read_ct, enqueued_at, vt, message)
OVERRIDING SYSTEM VALUE
VALUES
  (900003, 0, now() - interval '31 days', now(), '{"t":"viejo"}'),
  (900004, 0, now() - interval '10 days', now(), '{"t":"nuevo"}');
INSERT INTO pgmq.a_order_events_dlq (msg_id, read_ct, enqueued_at, archived_at, vt, message)
VALUES (900005, 0, now() - interval '40 days', now() - interval '31 days', now(), '{"t":"viejo"}');

INSERT INTO cron.job_run_details (jobid, runid, start_time, end_time, status)
VALUES
  (1, 900001, now() - interval '8 days', now() - interval '8 days', 'succeeded'),
  (1, 900002, now() - interval '1 day', now() - interval '1 day', 'succeeded');

-- ===== permisos =====
CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

SELECT pg_temp.as_user('d0000000-0000-0000-0000-000000000002');
SELECT throws_ok($$SELECT public.purge_expired_data()$$, '42501', NULL, 'authenticated no puede purgar');
SELECT throws_ok($$SELECT * FROM public.invoice_purge_queue$$, '42501', NULL, 'authenticated no ve la cola de facturas por borrar');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT public.purge_expired_data()$$, '42501', NULL, 'anon no puede purgar');
RESET ROLE;

SELECT lives_ok($$SELECT public.purge_expired_data()$$, 'la purga se ejecuta');

-- ===== lo vencido se borra, lo reciente queda =====
SELECT results_eq(
  $$SELECT id FROM public.orders ORDER BY id$$,
  $$VALUES ('e0000000-0000-0000-0000-000000000002'::uuid)$$,
  'solo queda el pedido reciente');
SELECT is(
  (SELECT count(*)::int FROM public.shipments WHERE order_id = 'e0000000-0000-0000-0000-000000000001'),
  0, 'su envio se borra en cascada');
SELECT results_eq(
  $$SELECT path FROM public.invoice_purge_queue$$,
  $$VALUES ('d0000000-0000-0000-0000-000000000001/e0000000-0000-0000-0000-000000000001.pdf'::text)$$,
  'la factura del pedido borrado queda anotada para borrarla de Storage');
SELECT results_eq(
  $$SELECT truck_id FROM public.telemetry ORDER BY truck_id$$,
  $$VALUES ('nueva'::text)$$,
  'telemetria: fuera la vieja y la fechada en el futuro');
SELECT results_eq(
  $$SELECT msg_id FROM pgmq.a_order_events WHERE msg_id >= 900000$$,
  $$VALUES (900002::bigint)$$,
  'archivo pgmq: 7 dias');
SELECT results_eq(
  $$SELECT msg_id FROM pgmq.q_order_events_dlq WHERE msg_id >= 900000$$,
  $$VALUES (900004::bigint)$$,
  'DLQ: 30 dias');
SELECT is((SELECT count(*)::int FROM pgmq.a_order_events_dlq WHERE msg_id >= 900000), 0, 'archivo de la DLQ: 30 dias');
SELECT results_eq(
  $$SELECT runid FROM cron.job_run_details WHERE runid >= 900000$$,
  $$VALUES (900002::bigint)$$,
  'historial de pg_cron: 7 dias');
SELECT results_eq(
  $$SELECT id FROM auth.users WHERE id::text LIKE 'd0000000-%' ORDER BY id$$,
  $$VALUES
    ('d0000000-0000-0000-0000-000000000002'::uuid),
    ('d0000000-0000-0000-0000-000000000003'::uuid),
    ('d0000000-0000-0000-0000-000000000004'::uuid),
    ('d0000000-0000-0000-0000-000000000005'::uuid)$$,
  'solo se borra el anonimo viejo, sin pedidos y sin sesion reciente');

SELECT * FROM finish();
ROLLBACK;
