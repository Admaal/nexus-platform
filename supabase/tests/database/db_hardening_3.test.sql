-- Auditoría PR 1 (db_hardening_3): retención de awaiting_approval, caducidad AWAITING_PAYMENT,
-- active_user_id(), initplan en storage.objects, índices, privilegios, locks, constraints y limpieza.
BEGIN;
SELECT plan(29);

DELETE FROM public.agent_turns;
DELETE FROM public.agent_chats;
DELETE FROM public.orders;
DELETE FROM public.telemetry;
DELETE FROM public.stripe_events;
DELETE FROM pgmq.q_order_events;
DELETE FROM pgmq.q_order_events_dlq;

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data)
VALUES
  ('aaaaaaaa-0000-0000-0000-0000000003a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h3-a@test.local', '{}'),
  ('bbbbbbbb-0000-0000-0000-0000000003a2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h3-b@test.local', '{}'),
  ('cccccccc-0000-0000-0000-0000000003a3', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h3-op@test.local', '{"role":"operator"}');

INSERT INTO public.products (id, name, price) VALUES
  ('00000000-0000-0000-0000-0000000003a1', 'Test Caro 3', 349.99),
  ('00000000-0000-0000-0000-0000000003a2', 'Test Barato 3', 25.00)
ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price;

CREATE TEMP TABLE t_orders (name text PRIMARY KEY, order_id uuid);
GRANT ALL ON t_orders TO PUBLIC;
CREATE TEMP TABLE t_p (name text PRIMARY KEY, pid uuid);
GRANT ALL ON t_p TO PUBLIC;
CREATE TEMP TABLE t_m (name text PRIMARY KEY, msg_id bigint);
GRANT ALL ON t_m TO PUBLIC;

CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

CREATE FUNCTION pg_temp.oid(n text) RETURNS uuid LANGUAGE sql AS $$
  SELECT order_id FROM t_orders WHERE name = n;
$$;
CREATE FUNCTION pg_temp.ref(n text) RETURNS text LANGUAGE sql AS $$
  SELECT upper(split_part(pg_temp.oid(n)::text, '-', 1));
$$;
CREATE FUNCTION pg_temp.new_order(n text, uid text, product text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.as_user(uid);
  INSERT INTO t_orders SELECT n, public.place_order(
    jsonb_build_array(jsonb_build_object('product_id', product, 'quantity', 1)), 'Ada', n || '@test.local', 'Calle 1');
  RESET ROLE;
END $$;

\set A '''aaaaaaaa-0000-0000-0000-0000000003a1'''
\set B '''bbbbbbbb-0000-0000-0000-0000000003a2'''
\set OP '''cccccccc-0000-0000-0000-0000000003a3'''
\set IP '''aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'''

-- ===== 1. DB-A1: purge_expired_data no destruye por CASCADE pedidos >30d con propuesta awaiting_approval =====
SELECT pg_temp.new_order('old_aw', :A, '00000000-0000-0000-0000-0000000003a1');
SELECT public.confirm_order_payment('evt_3_aw', pg_temp.oid('old_aw'), 'fake', 'cs_3_aw', 34999, 'eur');
SELECT pg_temp.as_user(:A);
INSERT INTO t_p SELECT 'aw', (public.propose_order_cancellation(pg_temp.ref('old_aw'))->>'proposal_id')::uuid;
SELECT public.confirm_agent_proposal((SELECT pid FROM t_p WHERE name = 'aw'));
RESET ROLE;
-- Escenario real: el pedido tiene 35 días y la propuesta se abrió recientemente.
UPDATE public.orders SET created_at = now() - interval '35 days' WHERE id = pg_temp.oid('old_aw');

SELECT public.purge_expired_data();
SELECT public.purge_agent_data();

-- [1]
SELECT is(
  (SELECT count(*)::int FROM public.orders WHERE id = pg_temp.oid('old_aw')),
  1,
  'purge_expired_data preserva pedidos >30d con propuesta awaiting_approval'
);
-- [2]
SELECT is(
  (SELECT count(*)::int FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'aw') AND status = 'awaiting_approval'),
  1,
  'y su propuesta awaiting_approval sobrevive sin borrarse por CASCADE'
);

-- ===== 2. DB-A2: tope de AWAITING_PAYMENT activos por usuario y expire_unpaid_orders() =====
SELECT pg_temp.new_order('unpaid_1', :B, '00000000-0000-0000-0000-0000000003a2');
SELECT pg_temp.new_order('unpaid_2', :B, '00000000-0000-0000-0000-0000000003a2');
SELECT pg_temp.new_order('unpaid_3', :B, '00000000-0000-0000-0000-0000000003a2');
-- Pasados 15 min ya no aplica la ventana de 10 min, pero sí el tope de 3 AWAITING_PAYMENT activos.
UPDATE public.orders SET created_at = now() - interval '15 minutes' WHERE user_id = :B::uuid;

SELECT pg_temp.as_user(:B);
-- [3]
SELECT throws_ok(
  $$SELECT public.place_order('[{"product_id":"00000000-0000-0000-0000-0000000003a2","quantity":1}]'::jsonb, 'Ada', 'u4@test.local', 'Calle 1')$$,
  'PT429', 'RATE_LIMITED',
  'no se permite un 4o pedido AWAITING_PAYMENT activo del mismo usuario aunque pasen 10 min'
);
RESET ROLE;

-- Caducar impagados >2h
UPDATE public.orders SET created_at = now() - interval '3 hours' WHERE id = pg_temp.oid('unpaid_1');
SELECT pg_temp.as_user(:B);
INSERT INTO t_p SELECT 'exp_unpaid', (public.propose_order_cancellation(pg_temp.ref('unpaid_1'))->>'proposal_id')::uuid;
RESET ROLE;

-- [4]
SELECT is(public.expire_unpaid_orders(), 1, 'expire_unpaid_orders cancela solo los AWAITING_PAYMENT de >2 h');
-- [5]
SELECT is(
  (SELECT status || '/' || failure_reason FROM public.orders WHERE id = pg_temp.oid('unpaid_1')),
  'CANCELLED/PAYMENT_EXPIRED',
  'el pedido caducado pasa a CANCELLED con motivo PAYMENT_EXPIRED'
);
-- [6]
SELECT is(
  (SELECT status FROM public.shipments WHERE order_id = pg_temp.oid('unpaid_1')),
  'CANCELLED',
  'su envío pasa a CANCELLED'
);
-- [7]
SELECT is(
  (SELECT status FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'exp_unpaid')),
  'expired',
  'y su propuesta abierta pasa a expired'
);
-- [8]
SELECT ok(
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'expire-unpaid-orders' AND command LIKE '%expire_unpaid_orders%'),
  'pg_cron programa expire-unpaid-orders'
);

-- ===== 3. DB-M1: storage.objects usa initplan (SELECT auth.uid()) =====
-- [9]
SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'storage' AND tablename = 'objects'
       AND policyname = 'Leer facturas propias'
       AND qual ~ 'SELECT (public\.)?active_user_id\(\)'
  ),
  'la política Leer facturas propias en storage.objects envuelve active_user_id() en initplan'
);

-- ===== 4. DB-M2 & DB-B1: índices de retención y cola =====
-- [10]
SELECT ok(
  to_regclass('public.idx_telemetry_received_at') IS NOT NULL
  AND to_regclass('public.idx_telemetry_rate_bucket') IS NOT NULL
  AND to_regclass('pgmq.idx_q_order_events_order_id') IS NOT NULL,
  'existen los índices idx_telemetry_received_at, idx_telemetry_rate_bucket e idx_q_order_events_order_id'
);

-- ===== 5. DB-M3: privilegios residuales revocados =====
-- [11]
SELECT ok(
  NOT has_table_privilege('anon', 'public.shipments', 'REFERENCES')
  AND NOT has_table_privilege('authenticated', 'public.shipments', 'TRIGGER')
  AND NOT has_table_privilege('anon', 'public.refunds', 'REFERENCES')
  AND NOT has_table_privilege('authenticated', 'public.refunds', 'TRIGGER'),
  'anon y authenticated no tienen REFERENCES ni TRIGGER en shipments ni refunds'
);
-- [12]
SELECT ok(
  NOT has_table_privilege('anon', 'public.orders', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.shipments', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.order_event_steps', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.payments', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.refunds', 'SELECT'),
  'anon no tiene SELECT en orders, shipments, order_event_steps, payments ni refunds'
);
-- [13]
SELECT ok(
  NOT has_function_privilege('service_role', 'public.kick_order_worker()', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.sweep_order_worker()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.check_route_deviation()', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.active_user_id()', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.cancel_order_internal(uuid,text,uuid)', 'EXECUTE'),
  'funciones internas y trigger revocadas a roles externos'
);

-- ===== 6. DB-M4: active_user_id() rechaza usuarios baneados o borrados =====
UPDATE auth.users SET banned_until = now() + interval '1 hour' WHERE id = :A::uuid;
SELECT pg_temp.as_user(:A);
-- [14]
SELECT throws_ok(
  $$SELECT public.place_order('[{"product_id":"00000000-0000-0000-0000-0000000003a2","quantity":1}]'::jsonb, 'Ada', 'ban@test.local', 'Calle 1')$$,
  '28000', 'AUTH_REQUIRED',
  'usuario baneado no puede crear pedidos con JWT aún vigente'
);
-- [15]
SELECT is(
  public.request_order_cancellation(pg_temp.oid('old_aw')),
  'order-not-found',
  'usuario baneado no puede cancelar pedidos'
);
-- [16]
SELECT is(
  public.propose_order_cancellation(pg_temp.ref('old_aw'))->>'decision',
  'order-not-found',
  'usuario baneado no puede abrir propuestas'
);
-- [17]
SELECT throws_ok(
  $$SELECT public.request_order_processing(pg_temp.oid('old_aw'))$$,
  'P0002', 'ORDER_NOT_FOUND',
  'usuario baneado no puede lanzar redrive'
);
RESET ROLE;
UPDATE auth.users SET banned_until = NULL WHERE id = :A::uuid;

-- ===== 7. DB-M5, DB-B4, DB-B5: esquema, constraints y limpieza =====
-- [18]
SELECT throws_ok(
  $$INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status)
    VALUES ('null@test.local', 'Null', 'Calle 1', '[]'::jsonb, 10, 'aaaaaaaa-0000-0000-0000-0000000003a1', NULL)$$,
  '23502', NULL,
  'orders.status es NOT NULL'
);
-- [19]
SELECT is(
  (SELECT column_default FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'status'),
  '''AWAITING_PAYMENT''::text',
  'orders.status tiene DEFAULT AWAITING_PAYMENT'
);
-- [20]
SELECT throws_ok(
  $$INSERT INTO public.telemetry (truck_id, lat, lon) VALUES ('bad-lat', 91, 0)$$,
  '23514', NULL,
  'telemetry rechaza lat fuera de [-90, 90]'
);
-- [21]
SELECT throws_ok(
  $$INSERT INTO public.telemetry (truck_id, lat, lon) VALUES ('bad-lon', 0, -181)$$,
  '23514', NULL,
  'telemetry rechaza lon fuera de [-180, 180]'
);
-- [22]
SELECT throws_ok(
  $$INSERT INTO public.stripe_events (event_id, type) VALUES ('   ', 'checkout.session.completed')$$,
  '23514', NULL,
  'stripe_events rechaza event_id vacío o espacios'
);
-- [23]
SELECT ok(
  to_regclass('public.worker_heartbeat') IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'quantity'
  )
  AND EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'invoice_purge_queue' AND column_name = 'next_retry_at'
  ),
  'worker_heartbeat y orders.quantity eliminados; invoice_purge_queue tiene next_retry_at'
);

-- ===== 8. DB-B2 & DB-B3: edge cases en RPCs =====
-- reject_agent_proposal expira propuesta caducada en lugar de marcarla rejected
SELECT pg_temp.new_order('rej_exp', :A, '00000000-0000-0000-0000-0000000003a2');
SELECT pg_temp.as_user(:A);
INSERT INTO t_p SELECT 'rej_exp', (public.propose_order_cancellation(pg_temp.ref('rej_exp'))->>'proposal_id')::uuid;
RESET ROLE;
UPDATE public.agent_proposals SET expires_at = now() - interval '1 minute' WHERE id = (SELECT pid FROM t_p WHERE name = 'rej_exp');
SELECT pg_temp.as_user(:A);
-- [24]
SELECT is(
  public.reject_agent_proposal((SELECT pid FROM t_p WHERE name = 'rej_exp')),
  'expired',
  'reject_agent_proposal devuelve expired si la propuesta ya caducó'
);
RESET ROLE;

-- start_agent_chat comprueba límite de 20 turnos/24h del usuario
INSERT INTO public.agent_turns (user_id, created_at)
SELECT :A::uuid, now() - interval '1 hour' FROM generate_series(1, 20);
-- [25]
SELECT is(
  public.start_agent_chat(:A::uuid, :IP)->>'decision',
  'rate-limited',
  'start_agent_chat rechaza con rate-limited cuando el usuario agotó 20 turnos en 24 h'
);

-- worker_dead_letter con p_error NULL no produce failure_reason NULL
SELECT pg_temp.new_order('dlq_null', :A, '00000000-0000-0000-0000-0000000003a2');
SELECT public.confirm_order_payment('evt_3_dlq', pg_temp.oid('dlq_null'), 'fake', 'cs_3_dlq', 2500, 'eur');
INSERT INTO t_m SELECT 'dlq_null', pgmq.send('order_events', jsonb_build_object('type', 'order.created', 'order_id', pg_temp.oid('dlq_null')));
SELECT public.worker_dead_letter(
  (SELECT msg_id FROM t_m WHERE name = 'dlq_null'),
  jsonb_build_object('type', 'order.created', 'order_id', pg_temp.oid('dlq_null')),
  'PERMANENT_ERROR',
  NULL
);
-- [26]
SELECT is(
  (SELECT failure_reason FROM public.orders WHERE id = pg_temp.oid('dlq_null')),
  'PERMANENT_ERROR',
  'worker_dead_letter no escribe failure_reason NULL cuando p_error es NULL'
);

-- telemetry_rate_ok valida p_window_seconds > 0
-- [27]
SELECT throws_ok(
  $$SELECT public.telemetry_rate_ok('truck-1', 10, 0)$$,
  '22023', 'INVALID_ARGUMENT',
  'telemetry_rate_ok rechaza p_window_seconds <= 0'
);

-- decide_agent_approval aprueba propuesta awaiting_approval con orden canónico de locks
SELECT pg_temp.as_user(:OP);
-- [28]
SELECT is(
  public.decide_agent_approval((SELECT pid FROM t_p WHERE name = 'aw'), true),
  'cancel-and-refund',
  'decide_agent_approval aprueba la propuesta awaiting_approval superviviente'
);
RESET ROLE;
-- [29]
SELECT is(
  (SELECT status FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'aw')),
  'confirmed',
  'y la propuesta queda en status confirmed'
);

SELECT * FROM finish();
ROLLBACK;
