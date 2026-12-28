-- Bloque 5A: poison-pill DLQ, retención segura de reembolsos/aprobaciones, propuestas abiertas al cancelar,
-- validación pre-aprobación >200 €, confirm_order_payment en FAILED/NULL, sweep condicional y RLS initplan.
BEGIN;
SELECT plan(18);

DELETE FROM public.agent_turns;
DELETE FROM public.orders;
DELETE FROM public.telemetry;
DELETE FROM public.stripe_events;
DELETE FROM pgmq.q_order_events;
DELETE FROM pgmq.q_order_events_dlq;

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data)
VALUES
  ('aaaaaaaa-0000-0000-0000-0000000005a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h5a-a@test.local', '{}'),
  ('cccccccc-0000-0000-0000-0000000005a3', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h5a-op@test.local', '{"role":"operator"}');

INSERT INTO public.products (id, name, price) VALUES
  ('00000000-0000-0000-0000-0000000005a1', 'Test Caro 5A', 349.99),
  ('00000000-0000-0000-0000-0000000005a2', 'Test Barato 5A', 25.00)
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

\set A '''aaaaaaaa-0000-0000-0000-0000000005a1'''
\set OP '''cccccccc-0000-0000-0000-0000000005a3'''

-- ===== 1. worker_dead_letter: poison pill no-UUID y sin duplicados en DLQ =====
INSERT INTO t_m SELECT 'poison', pgmq.send('order_events', '{"type":"order.created","order_id":"no-es-uuid"}'::jsonb);

-- [1]
SELECT lives_ok(
  $$SELECT public.worker_dead_letter((SELECT msg_id FROM t_m WHERE name = 'poison'), '{"type":"order.created","order_id":"no-es-uuid"}'::jsonb, 'PERMANENT_ERROR', 'invalid payload')$$,
  'worker_dead_letter no lanza 22P02 con order_id no-UUID'
);
-- [2]
SELECT is(
  (SELECT count(*)::int FROM pgmq.q_order_events WHERE msg_id = (SELECT msg_id FROM t_m WHERE name = 'poison')),
  0,
  'el mensaje poison pill sale de pgmq.q_order_events'
);
-- [3]
SELECT is(
  (SELECT count(*)::int FROM pgmq.q_order_events_dlq WHERE message->>'order_id' = 'no-es-uuid'),
  1,
  'y llega exactamente una vez a order_events_dlq'
);
-- Segunda llamada con el mismo msg_id ya archivado: no debe duplicar en DLQ.
SELECT public.worker_dead_letter((SELECT msg_id FROM t_m WHERE name = 'poison'), '{"type":"order.created","order_id":"no-es-uuid"}'::jsonb, 'PERMANENT_ERROR', 'retry dup');
-- [4]
SELECT is(
  (SELECT count(*)::int FROM pgmq.q_order_events_dlq WHERE message->>'order_id' = 'no-es-uuid'),
  1,
  'una segunda llamada a worker_dead_letter con el mismo msg_id no duplica en DLQ'
);

-- ===== 2. purge_expired_data y purge_agent_data protegen reembolsos y aprobaciones pendientes =====
SELECT pg_temp.new_order('old_done', :A, '00000000-0000-0000-0000-0000000005a2');
SELECT public.confirm_order_payment('evt_5a_done', pg_temp.oid('old_done'), 'fake', 'cs_5a_done', 2500, 'eur');
UPDATE public.orders SET status = 'COMPLETED', created_at = now() - interval '35 days' WHERE id = pg_temp.oid('old_done');

SELECT pg_temp.new_order('old_refunding', :A, '00000000-0000-0000-0000-0000000005a2');
SELECT public.confirm_order_payment('evt_5a_ref', pg_temp.oid('old_refunding'), 'fake', 'cs_5a_ref', 2500, 'eur');
SELECT pg_temp.as_user(:A);
SELECT public.request_order_cancellation(pg_temp.oid('old_refunding'));
RESET ROLE;
UPDATE public.orders SET created_at = now() - interval '35 days' WHERE id = pg_temp.oid('old_refunding');

SELECT pg_temp.new_order('old_awaiting', :A, '00000000-0000-0000-0000-0000000005a1');
SELECT public.confirm_order_payment('evt_5a_aw', pg_temp.oid('old_awaiting'), 'fake', 'cs_5a_aw', 34999, 'eur');
SELECT pg_temp.as_user(:A);
INSERT INTO t_p SELECT 'aw', (public.propose_order_cancellation(pg_temp.ref('old_awaiting'))->>'proposal_id')::uuid;
SELECT public.confirm_agent_proposal((SELECT pid FROM t_p WHERE name = 'aw'));
RESET ROLE;
UPDATE public.agent_proposals SET created_at = now() - interval '35 days' WHERE id = (SELECT pid FROM t_p WHERE name = 'aw');

SELECT public.purge_expired_data();
SELECT public.purge_agent_data();

-- [5]
SELECT is(
  (SELECT count(*)::int FROM public.orders WHERE id = pg_temp.oid('old_done')),
  0,
  'purge_expired_data borra pedidos COMPLETED de >30 días'
);
-- [6]
SELECT is(
  (SELECT count(*)::int FROM public.orders WHERE id = pg_temp.oid('old_refunding')),
  1,
  'purge_expired_data preserva pedidos REFUNDING / con reembolso pending'
);
-- [7]
SELECT is(
  (SELECT count(*)::int FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'aw')),
  1,
  'purge_agent_data preserva propuestas en awaiting_approval'
);

-- ===== 3. cancel_order_internal cierra propuestas awaiting_approval y confirm_agent_proposal valida entrega =====
SELECT pg_temp.as_user(:A);
SELECT public.request_order_cancellation(pg_temp.oid('old_awaiting'));
RESET ROLE;

-- [8]
SELECT is(
  (SELECT status FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'aw')),
  'expired',
  'la cancelación manual cierra la propuesta awaiting_approval pendiente'
);

SELECT pg_temp.new_order('delivered_big', :A, '00000000-0000-0000-0000-0000000005a1');
SELECT public.confirm_order_payment('evt_5a_del', pg_temp.oid('delivered_big'), 'fake', 'cs_5a_del', 34999, 'eur');
SELECT pg_temp.as_user(:A);
INSERT INTO t_p SELECT 'del', (public.propose_order_cancellation(pg_temp.ref('delivered_big'))->>'proposal_id')::uuid;
RESET ROLE;
UPDATE public.shipments SET status = 'DELIVERED' WHERE order_id = pg_temp.oid('delivered_big');

SELECT pg_temp.as_user(:A);
-- [9]
SELECT is(
  public.confirm_agent_proposal((SELECT pid FROM t_p WHERE name = 'del')),
  'too-late',
  'confirm_agent_proposal (>200 €) devuelve too-late si el pedido ya se entregó'
);
RESET ROLE;
-- [10]
SELECT is(
  (SELECT status FROM public.agent_proposals WHERE id = (SELECT pid FROM t_p WHERE name = 'del')),
  'confirmed',
  'y no mete en awaiting_approval un pedido ya entregado'
);

-- ===== 4. confirm_order_payment: FAILED es pagado + valida amount <= 0 y currency NULL =====
SELECT pg_temp.new_order('failed_order', :A, '00000000-0000-0000-0000-0000000005a2');
SELECT public.confirm_order_payment('evt_5a_f1', pg_temp.oid('failed_order'), 'fake', 'cs_5a_f1', 2500, 'eur');
UPDATE public.orders SET status = 'FAILED' WHERE id = pg_temp.oid('failed_order');

-- [11]
SELECT is(
  public.confirm_order_payment('evt_5a_f2', pg_temp.oid('failed_order'), 'fake', 'cs_5a_f1', 2500, 'eur'),
  'duplicate',
  'confirm_order_payment clasifica como duplicate un reenvío del mismo cobro sobre pedido FAILED'
);
-- [12]
SELECT is(
  public.confirm_order_payment('evt_5a_f3', pg_temp.oid('failed_order'), 'fake', 'cs_5a_f_other', 2500, 'eur'),
  'already-paid',
  'confirm_order_payment clasifica como already-paid otro cobro sobre pedido FAILED'
);
-- [13]
SELECT throws_ok(
  $$SELECT public.confirm_order_payment('evt_5a_neg', pg_temp.oid('failed_order'), 'fake', 'cs_neg', 0, 'eur')$$,
  '22023',
  'INVALID_PAYMENT_AMOUNT',
  'confirm_order_payment rechaza p_amount_minor <= 0 con 22023'
);
-- [14]
SELECT throws_ok(
  $$SELECT public.confirm_order_payment('evt_5a_nocur', pg_temp.oid('failed_order'), 'fake', 'cs_nocur', 2500, NULL)$$,
  '22023',
  'INVALID_PAYMENT_CURRENCY',
  'confirm_order_payment rechaza p_currency NULL con 22023'
);

-- ===== 5. order-worker-sweep usa sweep_order_worker y kick_order_worker fija timeout 15s =====
-- [15]
SELECT ok(
  EXISTS (
    SELECT 1 FROM cron.job
     WHERE jobname = 'order-worker-sweep'
       AND command LIKE '%sweep_order_worker%'
  ),
  'order-worker-sweep invoca sweep_order_worker() en lugar de kick_order_worker() en vacío'
);
-- [16]
SELECT ok(
  pg_get_functiondef('public.kick_order_worker()'::regprocedure) LIKE '%timeout_milliseconds := 15000%',
  'kick_order_worker configura timeout_milliseconds de 15 s'
);

-- ===== 6. Políticas RLS optimizadas con (SELECT auth.uid()) y sin exposición cross-user =====
-- [17]
SELECT is(
  (SELECT count(*)::int FROM pg_policies
    WHERE schemaname = 'public'
      AND (
        (tablename = 'orders' AND policyname = 'Permitir leer propios pedidos')
        OR (tablename = 'shipments' AND policyname = 'Leer envios de los propios pedidos')
        OR (tablename = 'order_event_steps' AND policyname = 'Leer pasos de los propios pedidos')
        OR (tablename = 'payments' AND policyname = 'payments_select_own')
        OR (tablename = 'refunds' AND policyname = 'refunds_select_own')
        OR (tablename = 'agent_proposals' AND policyname = 'agent_proposals_select_own')
      )
      AND qual ~ 'SELECT (public\.)?active_user_id\(\)'),
  6,
  'las 6 políticas RLS envuelven active_user_id() en initplan (auth_rls_initplan)'
);
-- [18]
SELECT pg_temp.as_user(:OP);
SELECT is(
  (SELECT count(*)::int FROM public.orders WHERE id = pg_temp.oid('failed_order')),
  0,
  'RLS en orders sigue aislando pedidos ajenos tras la optimización initplan'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
