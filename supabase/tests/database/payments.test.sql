BEGIN;
SELECT plan(27);

DELETE FROM public.orders;

INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'a@test.local'),
  ('bbbbbbbb-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'b@test.local');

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

CREATE FUNCTION pg_temp.queued() RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM pgmq.q_order_events
   WHERE message->>'order_id' = (SELECT order_id::text FROM t_ctx) AND message->>'type' = 'order.created';
$$;
CREATE FUNCTION pg_temp.status() RETURNS text LANGUAGE sql AS $$
  SELECT status FROM public.orders WHERE id = (SELECT order_id FROM t_ctx);
$$;
CREATE FUNCTION pg_temp.payments() RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.payments WHERE order_id = (SELECT order_id FROM t_ctx);
$$;

-- ===== place_order espera el pago =====
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO t_ctx SELECT public.place_order(
  '[{"product_id":"00000000-0000-0000-0000-0000000000a1","quantity":1}]'::jsonb, 'Ada', 'ada@test.local', 'Calle 1');

SELECT throws_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$,
  'PT402', 'NOT_PAID', 'un pedido sin pagar no se puede reprocesar');
RESET ROLE;

SELECT is(pg_temp.status(), 'AWAITING_PAYMENT', 'place_order deja el pedido esperando el pago');
SELECT is(pg_temp.queued(), 0, 'place_order ya no encola order.created');

-- ===== permisos =====
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok(
  $$SELECT public.confirm_order_payment('evt_x', (SELECT order_id FROM t_ctx), 'fake', 'cs_x', 1999, 'eur')$$,
  '42501', NULL, 'authenticated no puede confirmar pagos');
SELECT throws_ok(
  $$SELECT public.expire_order_payment('evt_y', (SELECT order_id FROM t_ctx))$$,
  '42501', NULL, 'authenticated no puede expirar pagos');
RESET ROLE;
SELECT ok(NOT has_function_privilege('anon', 'public.confirm_order_payment(text,uuid,text,text,integer,text)', 'EXECUTE'),
  'anon no puede confirmar pagos');

-- ===== importe que no cuadra =====
SELECT is(public.confirm_order_payment('evt_bad', (SELECT order_id FROM t_ctx), 'stripe', 'cs_bad', 1998, 'eur'),
  'amount-mismatch', 'un importe distinto se rechaza');
SELECT is(pg_temp.status(), 'AWAITING_PAYMENT', 'y el pedido sigue esperando el pago');
SELECT is(pg_temp.queued(), 0, 'y no se encola');
SELECT is((SELECT status FROM public.payments WHERE provider_ref = 'cs_bad'), 'unmatched',
  'el cobro queda registrado para conciliar');

SELECT is(public.confirm_order_payment('evt_usd', (SELECT order_id FROM t_ctx), 'stripe', 'cs_usd', 1999, 'usd'),
  'currency-mismatch', 'otra moneda se rechaza');

-- ===== pago correcto =====
SELECT is(public.confirm_order_payment('evt_ok', (SELECT order_id FROM t_ctx), 'stripe', 'cs_ok', 1999, 'EUR'),
  'mark-paid', 'el importe exacto marca el pedido como pagado');
SELECT is(pg_temp.status(), 'PENDING', 'el pedido pagado pasa a PENDING');
SELECT is(pg_temp.queued(), 1, 'y se encola order.created una vez');

-- ===== reintentos del webhook =====
SELECT is(public.confirm_order_payment('evt_ok', (SELECT order_id FROM t_ctx), 'stripe', 'cs_ok', 1999, 'eur'),
  'duplicate', 'el mismo evento repetido es un duplicado');
SELECT is(public.confirm_order_payment('evt_other', (SELECT order_id FROM t_ctx), 'stripe', 'cs_ok', 1999, 'eur'),
  'duplicate', 'otro evento para un pedido ya pagado es un duplicado');
SELECT is(pg_temp.queued(), 1, 'los duplicados no vuelven a encolar');
SELECT is((SELECT count(*)::int FROM public.payments WHERE order_id = (SELECT order_id FROM t_ctx) AND status = 'succeeded'),
  1, 'ni duplican el pago');

-- ===== aislamiento =====
SELECT pg_temp.as_user('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is(pg_temp.payments(), 0, 'B no ve los pagos de A');
SELECT throws_ok($$SELECT count(*) FROM public.stripe_events$$, '42501', NULL, 'nadie autenticado lee stripe_events');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT ok(pg_temp.payments() >= 1, 'A ve sus pagos');
RESET ROLE;

-- ===== expiración de Checkout =====
DELETE FROM t_ctx;
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
INSERT INTO t_ctx SELECT public.place_order(
  '[{"product_id":"00000000-0000-0000-0000-0000000000a1","quantity":2}]'::jsonb, 'Ada', 'ada@test.local', 'Calle 1');
RESET ROLE;
SELECT is(public.expire_order_payment('evt_exp', (SELECT order_id FROM t_ctx)), 'cancelled',
  'una sesión expirada cancela el pedido sin pagar');
SELECT is(public.confirm_order_payment('evt_late', (SELECT order_id FROM t_ctx), 'stripe', 'cs_late', 3998, 'eur'),
  'not-payable', 'un pago tardío sobre un pedido cancelado no lo reabre');
SELECT is(public.expire_order_payment('evt_exp', (SELECT order_id FROM t_ctx)), 'duplicate',
  'la misma expiración reenviada es un duplicado');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($$SELECT public.request_order_processing((SELECT order_id FROM t_ctx))$$,
  'PT402', 'NOT_PAID', 'un pedido cancelado no se puede reprocesar');
RESET ROLE;

-- ===== pedido inexistente =====
SELECT is(public.confirm_order_payment('evt_ghost', '00000000-0000-0000-0000-00000000dead', 'stripe', 'cs_ghost', 100, 'eur'),
  'order-not-found', 'un pago de un pedido inexistente no registra cobro');
SELECT is((SELECT count(*)::int FROM public.payments WHERE provider_ref = 'cs_ghost'), 0, 'ni deja fila en payments');

SELECT * FROM finish();
ROLLBACK;
