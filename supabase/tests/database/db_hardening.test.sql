-- Bloque 2A: endurecimiento de BD, integridad de pagos/propuestas, privilegios, retención e índices.
BEGIN;
SELECT plan(30);

DELETE FROM public.agent_turns;
DELETE FROM public.orders;
DELETE FROM public.telemetry;
DELETE FROM public.stripe_events;
DELETE FROM pgmq.q_order_events;

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data)
VALUES
  ('aaaaaaaa-0000-0000-0000-0000000002a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h2a-a@test.local', '{}'),
  ('bbbbbbbb-0000-0000-0000-0000000002a2', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h2a-b@test.local', '{}'),
  ('cccccccc-0000-0000-0000-0000000002a3', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h2a-op@test.local', '{"role":"operator"}'),
  ('dddddddd-0000-0000-0000-0000000002a4', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h2a-c@test.local', '{}');

INSERT INTO public.products (id, name, price) VALUES
  ('00000000-0000-0000-0000-0000000002a1', 'Test Caro 2A', 349.99),
  ('00000000-0000-0000-0000-0000000002a2', 'Test Barato 2A', 25.00)
ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price;

CREATE TEMP TABLE t_orders (name text PRIMARY KEY, order_id uuid);
GRANT ALL ON t_orders TO PUBLIC;
CREATE TEMP TABLE t_p (name text PRIMARY KEY, pid uuid);
GRANT ALL ON t_p TO PUBLIC;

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

\set A '''aaaaaaaa-0000-0000-0000-0000000002a1'''
\set B '''bbbbbbbb-0000-0000-0000-0000000002a2'''
\set OP '''cccccccc-0000-0000-0000-0000000002a3'''
\set C '''dddddddd-0000-0000-0000-0000000002a4'''

-- ===== 1. Propuesta pre-pago >200 € no salta el gate de operador =====
SELECT pg_temp.new_order('prepay', :A, '00000000-0000-0000-0000-0000000002a1');
SELECT pg_temp.as_user(:A);
INSERT INTO t_p SELECT 'prepay', (public.propose_order_cancellation(pg_temp.ref('prepay'))->>'proposal_id')::uuid;
RESET ROLE;

SELECT public.confirm_order_payment('evt_2a_prepay', pg_temp.oid('prepay'), 'fake', 'cs_2a_prepay', 34999, 'eur');
-- [1]
SELECT is(
  (SELECT status FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'prepay')),
  'expired',
  'propuesta pre-pago sobre pedido >200 € caduca al pagar'
);
SELECT pg_temp.as_user(:A);
-- [2]
SELECT is(
  public.confirm_agent_proposal((SELECT pid FROM t_p WHERE name = 'prepay')),
  'already-decided',
  'confirmar la propuesta pre-pago caducada devuelve already-decided'
);
RESET ROLE;
-- [3]
SELECT is(
  (SELECT count(*)::int FROM public.refunds WHERE order_id = pg_temp.oid('prepay')),
  0,
  'y no crea ningún reembolso'
);

-- Defensa en profundidad: incluso si existiera una propuesta abierta con refund_minor=0 en un pedido >200 € ya pagado
CREATE TEMP TABLE t_stale (id uuid);
GRANT ALL ON t_stale TO PUBLIC;
WITH ins AS (
  INSERT INTO public.agent_proposals (user_id, order_id, action, refund_minor, expires_at)
  VALUES (:A::uuid, pg_temp.oid('prepay'), 'cancel_order', 0, now() + interval '15 minutes')
  RETURNING id
)
INSERT INTO t_stale (id) SELECT id FROM ins;

SELECT pg_temp.as_user(:A);
-- [4]
SELECT is(
  public.confirm_agent_proposal((SELECT id FROM t_stale)),
  'awaiting-approval',
  'confirm_agent_proposal recalcula refund_minor >200 € desde payments y exige operador'
);
RESET ROLE;
-- [5]
SELECT is(
  (SELECT refund_minor FROM public.agent_proposals WHERE id = (SELECT id FROM t_stale)),
  34999,
  'y actualiza refund_minor al importe real cobrado'
);
-- [6]
SELECT ok(
  (SELECT status FROM public.agent_proposals WHERE id = (SELECT id FROM t_stale)) = 'awaiting_approval'
  AND (SELECT count(*)::int FROM public.refunds WHERE order_id = pg_temp.oid('prepay')) = 0,
  'y deja la propuesta en awaiting_approval sin lanzar reembolso'
);

-- Refresco de refund_minor al reutilizar una propuesta abierta en propose_order_cancellation
SELECT pg_temp.new_order('refresh', :A, '00000000-0000-0000-0000-0000000002a1');
SELECT public.confirm_order_payment('evt_2a_refresh', pg_temp.oid('refresh'), 'fake', 'cs_2a_refresh', 34999, 'eur');
INSERT INTO public.agent_proposals (user_id, order_id, action, refund_minor, expires_at)
VALUES (:A::uuid, pg_temp.oid('refresh'), 'cancel_order', 0, now() + interval '15 minutes');
SELECT pg_temp.as_user(:A);
-- [7]
SELECT is(
  (public.propose_order_cancellation(pg_temp.ref('refresh'))->>'needs_approval')::boolean,
  true,
  'propose_order_cancellation refresca refund_minor si reutiliza propuesta desactualizada'
);
RESET ROLE;

-- ===== 2. expire_order_payment cancela también shipments y expira propuestas =====
SELECT pg_temp.new_order('exp', :A, '00000000-0000-0000-0000-0000000002a2');
SELECT pg_temp.as_user(:A);
INSERT INTO t_p SELECT 'exp', (public.propose_order_cancellation(pg_temp.ref('exp'))->>'proposal_id')::uuid;
RESET ROLE;
-- [8]
SELECT is(public.expire_order_payment('evt_2a_exp', pg_temp.oid('exp')), 'cancelled',
  'expire_order_payment cancela el pedido');
-- [9]
SELECT is((SELECT status FROM public.shipments WHERE order_id = pg_temp.oid('exp')), 'CANCELLED',
  'expire_order_payment pasa shipments a CANCELLED');
-- [10]
SELECT is((SELECT status FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'exp')), 'expired',
  'expire_order_payment expira propuestas proposed abiertas del pedido');

-- ===== 3. confirm_order_payment ante ON CONFLICT (provider, provider_ref) =====
SELECT pg_temp.new_order('dup_ref_1', :B, '00000000-0000-0000-0000-0000000002a2');
SELECT pg_temp.new_order('dup_ref_2', :B, '00000000-0000-0000-0000-0000000002a2');
SELECT public.confirm_order_payment('evt_2a_d1', pg_temp.oid('dup_ref_1'), 'stripe', 'cs_2a_shared', 2500, 'eur');
-- [11]
SELECT is(
  public.confirm_order_payment('evt_2a_d2', pg_temp.oid('dup_ref_2'), 'stripe', 'cs_2a_shared', 2500, 'eur'),
  'duplicate',
  'confirm_order_payment devuelve duplicate si (provider, provider_ref) ya existe en payments'
);
-- [12]
SELECT is(
  (SELECT status FROM public.orders WHERE id = pg_temp.oid('dup_ref_2')),
  'AWAITING_PAYMENT',
  'y no pasa el segundo pedido a PENDING'
);
-- [13]
SELECT is(
  (SELECT count(*)::int FROM pgmq.q_order_events
    WHERE message->>'order_id' = pg_temp.oid('dup_ref_2')::text AND message->>'type' = 'order.created'),
  0,
  'ni encola order.created'
);

-- ===== 4. request_order_processing no se bloquea por un refund.requested pendiente =====
SELECT pg_temp.new_order('redrive', :B, '00000000-0000-0000-0000-0000000002a2');
SELECT public.confirm_order_payment('evt_2a_rd', pg_temp.oid('redrive'), 'fake', 'cs_2a_rd', 2500, 'eur');
DELETE FROM pgmq.q_order_events WHERE message->>'order_id' = pg_temp.oid('redrive')::text;
UPDATE public.orders SET status = 'FAILED', failure_reason = 'TEST_FAIL' WHERE id = pg_temp.oid('redrive');
SELECT pgmq.send('order_events', jsonb_build_object(
  'event_id', gen_random_uuid(),
  'type', 'refund.requested',
  'order_id', pg_temp.oid('redrive'),
  'refund_id', gen_random_uuid(),
  'correlation_id', gen_random_uuid()
));
SELECT pg_temp.as_user(:B);
-- [14]
SELECT lives_ok(
  $$SELECT public.request_order_processing(pg_temp.oid('redrive'))$$,
  'request_order_processing reencola order.created aunque haya un refund.requested pendiente'
);
RESET ROLE;
-- [15]
SELECT ok(
  (SELECT status FROM public.orders WHERE id = pg_temp.oid('redrive')) = 'PENDING'
  AND EXISTS (
    SELECT 1 FROM pgmq.q_order_events
     WHERE message->>'order_id' = pg_temp.oid('redrive')::text
       AND message->>'type' = 'order.created'
  ),
  'y el pedido pasa a PENDING con un evento order.created en cola'
);

-- ===== 5. Permisos: TRUNCATE, DML, request_refund, is_operator, complete_refund, RLS orders =====
-- [16]
SELECT ok(
  NOT has_table_privilege('anon', 'public.products', 'TRUNCATE')
  AND NOT has_table_privilege('anon', 'public.orders', 'TRUNCATE')
  AND NOT has_table_privilege('anon', 'public.keep_alive', 'TRUNCATE')
  AND NOT has_table_privilege('anon', 'public.routes', 'TRUNCATE')
  AND NOT has_table_privilege('anon', 'public.worker_heartbeat', 'TRUNCATE')
  AND NOT has_table_privilege('anon', 'public.order_event_steps', 'TRUNCATE')
  AND NOT has_table_privilege('anon', 'public.payments', 'TRUNCATE'),
  'anon no tiene TRUNCATE en ninguna de las 7 tablas endurecidas'
);
-- [17]
SELECT ok(
  NOT has_table_privilege('authenticated', 'public.products', 'TRUNCATE')
  AND NOT has_table_privilege('authenticated', 'public.orders', 'TRUNCATE')
  AND NOT has_table_privilege('authenticated', 'public.keep_alive', 'TRUNCATE')
  AND NOT has_table_privilege('authenticated', 'public.routes', 'TRUNCATE')
  AND NOT has_table_privilege('authenticated', 'public.worker_heartbeat', 'TRUNCATE')
  AND NOT has_table_privilege('authenticated', 'public.order_event_steps', 'TRUNCATE')
  AND NOT has_table_privilege('authenticated', 'public.payments', 'TRUNCATE'),
  'authenticated no tiene TRUNCATE en ninguna de las 7 tablas endurecidas'
);
-- [18]
SELECT ok(
  NOT has_table_privilege('authenticated', 'public.products', 'INSERT')
  AND NOT has_table_privilege('authenticated', 'public.products', 'UPDATE')
  AND NOT has_table_privilege('authenticated', 'public.products', 'DELETE')
  AND NOT has_table_privilege('authenticated', 'public.keep_alive', 'INSERT')
  AND NOT has_table_privilege('authenticated', 'public.routes', 'DELETE')
  AND NOT has_table_privilege('authenticated', 'public.worker_heartbeat', 'UPDATE'),
  'authenticated no tiene permisos DML en products, keep_alive, routes ni worker_heartbeat'
);
-- [19]
SELECT ok(
  NOT has_function_privilege('service_role', 'public.request_refund(uuid, text)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.request_refund(uuid, text, text)', 'EXECUTE'),
  'service_role no puede ejecutar request_refund directamente'
);

SELECT pg_temp.as_user(:OP);
-- [20]
SELECT is(public.is_operator(), true, 'operador activo tiene is_operator() = true');
RESET ROLE;

UPDATE auth.users SET banned_until = now() + interval '1 day' WHERE id = :OP::uuid;
SELECT pg_temp.as_user(:OP);
-- [21]
SELECT is(public.is_operator(), false, 'operador baneado pierde is_operator()');
RESET ROLE;

UPDATE auth.users SET banned_until = NULL, deleted_at = now() WHERE id = :OP::uuid;
SELECT pg_temp.as_user(:OP);
-- [22]
SELECT is(public.is_operator(), false, 'operador con deleted_at pierde is_operator()');
RESET ROLE;
UPDATE auth.users SET deleted_at = NULL WHERE id = :OP::uuid;

-- [23]
SELECT throws_ok(
  $$SELECT public.complete_refund('00000000-0000-0000-0000-00000000dead', NULL)$$,
  '22023', 'INVALID_PROVIDER_REFUND_ID', 'complete_refund rechaza provider_refund_id NULL'
);
-- [24]
SELECT throws_ok(
  $$SELECT public.complete_refund('00000000-0000-0000-0000-00000000dead', '   ')$$,
  '22023', 'INVALID_PROVIDER_REFUND_ID', 'complete_refund rechaza provider_refund_id en blanco'
);

-- RLS SELECT en public.orders (aislamiento cross-user y anon)
SELECT pg_temp.as_user(:C);
-- [25]
SELECT is(
  (SELECT count(*)::int FROM public.orders WHERE user_id = :A::uuid),
  0,
  'RLS impide a otro usuario autenticado hacer SELECT sobre los pedidos de A'
);
RESET ROLE;
SET LOCAL ROLE anon;
-- [26]
SELECT is(
  (SELECT count(*)::int FROM public.orders),
  0,
  'RLS impide a anon hacer SELECT sobre orders'
);
RESET ROLE;

-- ===== 6. Purga de stripe_events, telemetry por received_at e índices =====
INSERT INTO public.stripe_events (event_id, type, order_id, received_at)
VALUES
  ('evt_2a_old', 'checkout.session.completed', NULL, now() - interval '31 days'),
  ('evt_2a_new', 'checkout.session.completed', NULL, now() - interval '10 days');

INSERT INTO public.telemetry (truck_id, lat, lon, "timestamp", received_at)
VALUES
  ('rec_vieja', 39.8, -4.0, now() - interval '1 hour', now() - interval '8 days'),
  ('rec_nueva', 39.8, -4.0, now() - interval '1 hour', now() - interval '1 day');

SELECT public.purge_expired_data();
-- [27]
SELECT results_eq(
  $$SELECT event_id FROM public.stripe_events WHERE event_id IN ('evt_2a_old', 'evt_2a_new') ORDER BY event_id$$,
  $$VALUES ('evt_2a_new'::text)$$,
  'purge_expired_data purga stripe_events >30d conservando los recientes'
);
-- [28]
SELECT results_eq(
  $$SELECT truck_id FROM public.telemetry WHERE truck_id IN ('rec_vieja', 'rec_nueva') ORDER BY truck_id$$,
  $$VALUES ('rec_nueva'::text)$$,
  'purge_expired_data purga telemetry con received_at >7d aunque timestamp sea reciente'
);
-- [29]
SELECT is(
  (SELECT count(*)::int FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname IN (
        'idx_stripe_events_order_id',
        'idx_stripe_events_received_at',
        'idx_payments_order_id',
        'idx_agent_proposals_order_id',
        'idx_agent_proposals_decided_by',
        'idx_agent_proposals_created_at',
        'idx_agent_turns_chat_id',
        'idx_agent_chats_created_at'
      )),
  8,
  'existen los 8 índices nuevos de FK y retención'
);
-- [30]
SELECT is(
  (SELECT count(*)::int FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_telemetry_truck_id'),
  0,
  'el índice redundante idx_telemetry_truck_id ya no existe'
);

SELECT * FROM finish();
ROLLBACK;
