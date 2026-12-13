BEGIN;
SELECT plan(46);

DELETE FROM public.orders;

INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'a@test.local'),
  ('bbbbbbbb-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'b@test.local');

INSERT INTO public.products (id, name, price) VALUES ('00000000-0000-0000-0000-0000000000a1', 'Test A', 19.99)
ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price;

CREATE TEMP TABLE t_orders (name text PRIMARY KEY, order_id uuid);
GRANT ALL ON t_orders TO PUBLIC;

CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

CREATE FUNCTION pg_temp.oid(n text) RETURNS uuid LANGUAGE sql AS $$
  SELECT order_id FROM t_orders WHERE name = n;
$$;
CREATE FUNCTION pg_temp.new_order(n text, uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.as_user(uid);
  INSERT INTO t_orders SELECT n, public.place_order(
    '[{"product_id":"00000000-0000-0000-0000-0000000000a1","quantity":1}]'::jsonb, 'Ada', 'ada@test.local', 'Calle 1');
  RESET ROLE;
END $$;
CREATE FUNCTION pg_temp.status(n text) RETURNS text LANGUAGE sql AS $$
  SELECT status FROM public.orders WHERE id = pg_temp.oid(n);
$$;
CREATE FUNCTION pg_temp.refunds(n text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.refunds WHERE order_id = pg_temp.oid(n);
$$;
CREATE FUNCTION pg_temp.refund_msgs(n text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM pgmq.q_order_events
   WHERE message->>'order_id' = pg_temp.oid(n)::text AND message->>'type' = 'refund.requested';
$$;
CREATE FUNCTION pg_temp.cancel(n text, uid text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.request_order_cancellation(pg_temp.oid(n));
  RESET ROLE;
  RETURN r;
END $$;

-- ===== cancelar un pedido pagado =====
SELECT pg_temp.new_order('paid', 'aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(public.confirm_order_payment('evt_paid', pg_temp.oid('paid'), 'fake', 'cs_paid', 1999, 'eur'), 'mark-paid',
  'el pedido de prueba queda pagado');

SELECT is(pg_temp.cancel('paid', 'bbbbbbbb-0000-0000-0000-000000000002'), 'order-not-found',
  'B no puede cancelar el pedido de A');
SELECT is(pg_temp.status('paid'), 'PENDING', 'y el pedido de A sigue intacto');

SELECT is(pg_temp.cancel('paid', 'aaaaaaaa-0000-0000-0000-000000000001'), 'cancel-and-refund',
  'A cancela su pedido pagado');
SELECT is(pg_temp.status('paid'), 'REFUNDING', 'el pedido queda reembolsándose');
SELECT is((SELECT status FROM public.shipments WHERE order_id = pg_temp.oid('paid')), 'CANCELLED',
  'el envío queda cancelado');
SELECT is(pg_temp.refunds('paid'), 1, 'se crea un reembolso');
SELECT is((SELECT reason || '/' || status || '/' || amount_minor FROM public.refunds WHERE order_id = pg_temp.oid('paid')),
  'USER_CANCELLED/pending/1999', 'por el importe cobrado, pendiente de ejecutar');
SELECT is(pg_temp.refund_msgs('paid'), 1, 'y se encola refund.requested');

SELECT is(pg_temp.cancel('paid', 'aaaaaaaa-0000-0000-0000-000000000001'), 'already-cancelled',
  'cancelar otra vez no hace nada');
SELECT is(pg_temp.refunds('paid'), 1, 'ni crea otro reembolso');
SELECT is(pg_temp.refund_msgs('paid'), 1, 'ni encola otro mensaje');

-- ===== el envío cancelado es final =====
UPDATE public.shipments SET status = 'IN_TRANSIT' WHERE order_id = pg_temp.oid('paid');
SELECT is((SELECT status FROM public.shipments WHERE order_id = pg_temp.oid('paid')), 'CANCELLED',
  'un reintento del worker no vuelve a poner el envío en camino');
INSERT INTO public.telemetry (truck_id, lat, lon) VALUES (pg_temp.oid('paid')::text, 37.236325, -3.646333);
SELECT is((SELECT status FROM public.shipments WHERE order_id = pg_temp.oid('paid')), 'CANCELLED',
  'ni una posición en destino lo marca entregado');

SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($$SELECT public.request_order_processing(pg_temp.oid('paid'))$$,
  'PT409', 'ORDER_CANCELLED', 'un pedido reembolsándose no se puede reprocesar');
RESET ROLE;

-- ===== completar el reembolso =====
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($$SELECT public.complete_refund((SELECT id FROM public.refunds LIMIT 1), 're_x')$$,
  '42501', NULL, 'authenticated no puede completar reembolsos');
RESET ROLE;
SELECT is(public.complete_refund((SELECT id FROM public.refunds WHERE order_id = pg_temp.oid('paid')), 're_paid'),
  'refunded', 'el servicio completa el reembolso');
SELECT is(pg_temp.status('paid'), 'REFUNDED', 'y el pedido queda reembolsado');
SELECT is((SELECT status || '/' || provider_refund_id FROM public.refunds WHERE order_id = pg_temp.oid('paid')),
  'succeeded/re_paid', 'con la referencia del proveedor');
SELECT is(public.complete_refund((SELECT id FROM public.refunds WHERE order_id = pg_temp.oid('paid')), 're_paid'),
  'duplicate', 'completarlo otra vez es un duplicado');
SELECT is(public.complete_refund('00000000-0000-0000-0000-00000000dead', 're_x'), 'refund-not-found',
  'un reembolso inexistente no hace nada');

SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok($$SELECT public.request_order_processing(pg_temp.oid('paid'))$$,
  'PT409', 'ORDER_CANCELLED', 'un pedido reembolsado no se puede reprocesar');
SELECT is((SELECT count(*)::int FROM public.refunds), 1, 'A ve su reembolso');
SELECT pg_temp.as_user('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM public.refunds), 0, 'B no ve los reembolsos de A');
RESET ROLE;

-- ===== cancelar sin pagar =====
SELECT pg_temp.new_order('unpaid', 'aaaaaaaa-0000-0000-0000-000000000001');
SELECT is(pg_temp.cancel('unpaid', 'aaaaaaaa-0000-0000-0000-000000000001'), 'cancel-unpaid',
  'un pedido sin pagar se cancela');
SELECT is((SELECT status || '/' || failure_reason FROM public.orders WHERE id = pg_temp.oid('unpaid')),
  'CANCELLED/USER_CANCELLED', 'con el motivo de la cancelación');
SELECT is(pg_temp.refunds('unpaid'), 0, 'y sin reembolso');

-- ===== cobro huérfano: pago tardío =====
SELECT is(public.confirm_order_payment('evt_late', pg_temp.oid('unpaid'), 'fake', 'cs_late', 1999, 'eur'), 'not-payable',
  'un pago tardío sobre el pedido cancelado no lo reabre');
SELECT is((SELECT reason FROM public.refunds WHERE order_id = pg_temp.oid('unpaid')), 'ORPHAN_PAYMENT',
  'pero se reembolsa solo');
SELECT is(pg_temp.status('unpaid'), 'CANCELLED', 'y el pedido sigue cancelado');

-- ===== demasiado tarde =====
SELECT pg_temp.new_order('delivered', 'aaaaaaaa-0000-0000-0000-000000000001');
SELECT public.confirm_order_payment('evt_deliv', pg_temp.oid('delivered'), 'fake', 'cs_deliv', 1999, 'eur');
UPDATE public.shipments SET status = 'DELIVERED' WHERE order_id = pg_temp.oid('delivered');
SELECT is(pg_temp.cancel('delivered', 'aaaaaaaa-0000-0000-0000-000000000001'), 'too-late',
  'tras la entrega ya no se puede cancelar');
SELECT is(pg_temp.refunds('delivered'), 0, 'ni se reembolsa');

-- ===== cobro huérfano: segundo cobro distinto sobre un pedido pagado =====
SELECT pg_temp.new_order('double', 'bbbbbbbb-0000-0000-0000-000000000002');
SELECT public.confirm_order_payment('evt_d1', pg_temp.oid('double'), 'fake', 'cs_d1', 1999, 'eur');
SELECT is(public.confirm_order_payment('evt_d2', pg_temp.oid('double'), 'fake', 'cs_d2', 1999, 'eur'), 'already-paid',
  'un cobro de otra sesión sobre un pedido pagado se detecta');
SELECT is(public.confirm_order_payment('evt_d2', pg_temp.oid('double'), 'fake', 'cs_d2', 1999, 'eur'), 'duplicate',
  'y su reenvío es un duplicado');
SELECT is((SELECT count(*)::int FROM public.refunds r JOIN public.payments p ON p.id = r.payment_id
            WHERE p.provider_ref = 'cs_d2' AND r.reason = 'ORPHAN_PAYMENT'), 1,
  'el segundo cobro se reembolsa una sola vez');

-- ===== un reembolso en la DLQ no cambia el pedido =====
SELECT public.worker_dead_letter(0, jsonb_build_object('type', 'refund.requested', 'order_id', pg_temp.oid('double')),
  'PERMANENT_ERROR', 'sin clave de Stripe');
SELECT is(pg_temp.status('double'), 'PENDING', 'un reembolso que falla no marca el pedido como FAILED');
SELECT public.worker_dead_letter(0, jsonb_build_object('type', 'order.created', 'order_id', pg_temp.oid('paid')),
  'MAX_ATTEMPTS_EXCEEDED', 'tarde');
SELECT is(pg_temp.status('paid'), 'REFUNDED', 'ni un pedido viejo en la DLQ pisa uno ya reembolsado');

-- ===== pedido anterior al cobro: se cancela sin reembolso =====
SELECT pg_temp.new_order('legacy', 'bbbbbbbb-0000-0000-0000-000000000002');
UPDATE public.orders SET status = 'COMPLETED' WHERE id = pg_temp.oid('legacy');
SELECT is(pg_temp.cancel('legacy', 'bbbbbbbb-0000-0000-0000-000000000002'), 'cancel-unpaid',
  'un pedido sin cobro registrado se cancela sin reembolso');
SELECT is(pg_temp.status('legacy'), 'CANCELLED', 'y queda cancelado');
SELECT is(pg_temp.refunds('legacy'), 0, 'sin reembolso que ejecutar');

-- ===== permisos =====
SELECT ok(NOT has_function_privilege('anon', 'public.request_order_cancellation(uuid)', 'EXECUTE'),
  'anon no puede cancelar pedidos');
SELECT ok(has_function_privilege('authenticated', 'public.request_order_cancellation(uuid)', 'EXECUTE'),
  'authenticated sí puede pedir cancelar (la función comprueba que el pedido sea suyo)');
SELECT ok(NOT has_function_privilege('anon', 'public.complete_refund(uuid, text)', 'EXECUTE'),
  'anon no puede completar reembolsos');
SELECT ok(has_function_privilege('service_role', 'public.complete_refund(uuid, text)', 'EXECUTE'),
  'service_role completa reembolsos');
SELECT ok(NOT has_function_privilege('anon', 'public.request_refund(uuid, text)', 'EXECUTE')
      AND NOT has_function_privilege('authenticated', 'public.request_refund(uuid, text)', 'EXECUTE'),
  'ningún cliente puede crear reembolsos');
SELECT ok(NOT has_table_privilege('authenticated', 'public.refunds', 'INSERT')
      AND NOT has_table_privilege('authenticated', 'public.refunds', 'UPDATE')
      AND NOT has_table_privilege('authenticated', 'public.refunds', 'DELETE'),
  'ni escribir en la tabla de reembolsos');

SELECT * FROM finish();
ROLLBACK;
