BEGIN;
SELECT plan(16);

DELETE FROM public.orders;

INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'a@test.local');

INSERT INTO public.products (id, name, price) VALUES ('00000000-0000-0000-0000-0000000000a1', 'Test A', 19.99)
ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price;

CREATE TEMP TABLE t_ctx (order_id uuid);
GRANT ALL ON t_ctx TO PUBLIC;

CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

-- Reprocesa como el propietario y vuelve a superusuario para inspeccionar.
CREATE FUNCTION pg_temp.queued() RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM pgmq.q_order_events WHERE message->>'order_id' = (SELECT order_id::text FROM t_ctx);
$$;
CREATE FUNCTION pg_temp.drain(p_status text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM pgmq.q_order_events WHERE message->>'order_id' = (SELECT order_id::text FROM t_ctx);
  UPDATE public.orders SET status = p_status WHERE id = (SELECT order_id FROM t_ctx);
END $$;

SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO t_ctx SELECT public.place_order(
  '[{"product_id":"00000000-0000-0000-0000-0000000000a1","quantity":1}]'::jsonb, 'Ada', 'ada@test.local', 'Calle 1');
RESET ROLE;
SELECT public.confirm_order_payment('evt_redrive', (SELECT order_id FROM t_ctx), 'fake', 'cs_redrive', 1999, 'eur');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');

-- ===== con el evento aun en cola =====
SELECT lives_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$, '1a llamada con evento en cola');
SELECT lives_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$, '2a llamada con evento en cola');
RESET ROLE;
SELECT is(pg_temp.queued(), 1, 'un pedido en cola no se vuelve a encolar');

-- ===== PROCESSING =====
SELECT pg_temp.drain('PROCESSING');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$, 'PROCESSING no da error');
RESET ROLE;
SELECT is(pg_temp.queued(), 0, 'PROCESSING no se reencola');
SELECT is((SELECT status FROM public.orders WHERE id = (SELECT order_id FROM t_ctx)), 'PROCESSING', 'y no cambia de estado');

-- ===== COMPLETED =====
SELECT pg_temp.drain('COMPLETED');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.request_order_processing((SELECT order_id FROM t_ctx));
RESET ROLE;
SELECT is(pg_temp.queued(), 0, 'COMPLETED no se reencola');

-- ===== FAILED: reintento con espera y tope =====
SELECT pg_temp.drain('FAILED');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$, '1er reintento');
SELECT lives_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$, 'doble pulsacion');
RESET ROLE;
SELECT is(pg_temp.queued(), 1, 'doble pulsacion deja un solo evento');
SELECT is((SELECT redrive_count FROM public.orders WHERE id = (SELECT order_id FROM t_ctx)), 1, 'cuenta un reintento');

SELECT pg_temp.drain('FAILED');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$,
  'PT429', 'RETRY_TOO_SOON', 'menos de 60 s despues se rechaza');
RESET ROLE;
SELECT is(pg_temp.queued(), 0, 'y no encola nada');

UPDATE public.orders SET last_redrive_at = now() - interval '61 seconds' WHERE id = (SELECT order_id FROM t_ctx);
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$, '2o reintento tras la espera');
RESET ROLE;

SELECT pg_temp.drain('FAILED');
UPDATE public.orders SET last_redrive_at = now() - interval '61 seconds' WHERE id = (SELECT order_id FROM t_ctx);
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$, '3er reintento');
RESET ROLE;

SELECT pg_temp.drain('FAILED');
UPDATE public.orders SET last_redrive_at = now() - interval '61 seconds' WHERE id = (SELECT order_id FROM t_ctx);
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$,
  'PT429', 'RETRY_LIMIT', 'el 4o reintento se rechaza');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
