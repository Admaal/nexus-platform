-- Propagación de W3C traceparent desde support-agent → agent_proposals → pgmq (order_events).
BEGIN;
SELECT plan(14);

DELETE FROM public.agent_turns;
DELETE FROM public.orders;
DELETE FROM pgmq.q_order_events;

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data)
VALUES
  ('aaaaaaaa-0000-0000-0000-00000000040a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tp-a@test.local', '{}'),
  ('bbbbbbbb-0000-0000-0000-00000000040b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tp-op@test.local', '{"role":"operator"}'),
  ('cccccccc-0000-0000-0000-00000000040c', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tp-c@test.local', '{}');

INSERT INTO public.products (id, name, price) VALUES
  ('00000000-0000-0000-0000-0000000004a1', 'Test Barato TP', 120.00),
  ('00000000-0000-0000-0000-0000000004a2', 'Test Caro TP', 349.99)
ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price;

CREATE TEMP TABLE t_orders (name text PRIMARY KEY, order_id uuid);
GRANT ALL ON t_orders TO PUBLIC;
CREATE TEMP TABLE t_p (name text PRIMARY KEY, r jsonb);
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
CREATE FUNCTION pg_temp.paid_order(n text, uid text, product text, minor int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.as_user(uid);
  INSERT INTO t_orders SELECT n, public.place_order(
    jsonb_build_array(jsonb_build_object('product_id', product, 'quantity', 1)), 'Ada', n || '@test.local', 'Calle 1');
  RESET ROLE;
  PERFORM public.confirm_order_payment('evt_tp_' || n, pg_temp.oid(n), 'fake', 'cs_tp_' || n, minor, 'eur');
END $$;
CREATE FUNCTION pg_temp.propose_tp(n text, uid text, tp text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.propose_order_cancellation(pg_temp.ref(n), tp);
  RESET ROLE;
  INSERT INTO t_p VALUES (n, r) ON CONFLICT (name) DO UPDATE SET r = EXCLUDED.r;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.pid(n text) RETURNS uuid LANGUAGE sql AS $$
  SELECT (r->>'proposal_id')::uuid FROM t_p WHERE name = n;
$$;

\set A '''aaaaaaaa-0000-0000-0000-00000000040a'''
\set OP '''bbbbbbbb-0000-0000-0000-00000000040b'''
\set C '''cccccccc-0000-0000-0000-00000000040c'''
\set TP1 '''00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'''
\set TP2 '''00-11112222333344445555666677778888-9999aaaabbbbcccc-01'''

SELECT pg_temp.paid_order('barato', :A, '00000000-0000-0000-0000-0000000004a1', 12000);
SELECT pg_temp.paid_order('caro', :A, '00000000-0000-0000-0000-0000000004a2', 34999);
SELECT pg_temp.paid_order('manual', :C, '00000000-0000-0000-0000-0000000004a1', 12000);
SELECT pg_temp.paid_order('invalido', :C, '00000000-0000-0000-0000-0000000004a1', 12000);

-- ===== 1. Flujo directo (< 200 €): propuesta → confirmación → pgmq =====
SELECT pg_temp.propose_tp('barato', :A, :TP1);

SELECT is(
  (SELECT traceparent FROM public.agent_proposals WHERE id = pg_temp.pid('barato')),
  :TP1,
  'propose_order_cancellation guarda el traceparent W3C en la propuesta'
);

SELECT pg_temp.as_user(:A);
SELECT is(public.confirm_agent_proposal(pg_temp.pid('barato')), 'cancel-and-refund',
  'confirmar propuesta < 200 € cancela y encola reembolso');
RESET ROLE;

SELECT is(
  (SELECT message->>'traceparent' FROM pgmq.q_order_events
    WHERE message->>'type' = 'refund.requested' AND message->>'order_id' = pg_temp.oid('barato')::text),
  :TP1,
  'el evento refund.requested en pgmq lleva el traceparent de la propuesta'
);

-- ===== 2. Flujo operador (> 200 €): propuesta → awaiting_approval → decide_agent_approval → pgmq =====
SELECT pg_temp.propose_tp('caro', :A, :TP2);

SELECT pg_temp.as_user(:A);
SELECT is(public.confirm_agent_proposal(pg_temp.pid('caro')), 'awaiting-approval',
  'confirmar > 200 € queda en espera de operador');
RESET ROLE;

SELECT pg_temp.as_user(:OP);
SELECT is(public.decide_agent_approval(pg_temp.pid('caro'), true), 'cancel-and-refund',
  'el operador aprueba y encola el reembolso');
RESET ROLE;

SELECT is(
  (SELECT message->>'traceparent' FROM pgmq.q_order_events
    WHERE message->>'type' = 'refund.requested' AND message->>'order_id' = pg_temp.oid('caro')::text),
  :TP2,
  'la aprobación del operador también propaga el traceparent a pgmq'
);

-- ===== 3. Cancelación manual (sin agente): no añade traceparent =====
SELECT pg_temp.as_user(:C);
SELECT is(public.request_order_cancellation(pg_temp.oid('manual')), 'cancel-and-refund',
  'la cancelación manual sigue funcionando sin traceparent');
RESET ROLE;

SELECT is(
  (SELECT message ? 'traceparent' FROM pgmq.q_order_events
    WHERE message->>'type' = 'refund.requested' AND message->>'order_id' = pg_temp.oid('manual')::text),
  false,
  'la cancelación manual no mete clave traceparent en el payload pgmq'
);

-- ===== 4. Formato inválido: RPC lo ignora con NULL y la tabla rechaza escritura directa =====
SELECT is(pg_temp.propose_tp('invalido', :C, 'not-valid-traceparent')->>'decision', 'cancel-and-refund',
  'un traceparent mal formado en la RPC no rompe la propuesta');
SELECT is(
  (SELECT traceparent FROM public.agent_proposals WHERE id = pg_temp.pid('invalido')),
  NULL,
  'y se guarda como NULL en lugar de basura'
);

SELECT throws_ok(
  $$UPDATE public.agent_proposals SET traceparent = '00-00000000000000000000000000000000-00f067aa0ba902b7-01'$$,
  '23514',
  NULL,
  'el CHECK de agent_proposals rechaza traceId todo ceros'
);
SELECT throws_ok(
  $$UPDATE public.agent_proposals SET traceparent = 'malformado'$$,
  '23514',
  NULL,
  'el CHECK de agent_proposals rechaza cadenas fuera del formato W3C'
);

-- ===== 5. Privilegios de los nuevos overloads =====
SELECT ok(NOT has_function_privilege('anon', 'public.propose_order_cancellation(text, text)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.propose_order_cancellation(text, text)', 'EXECUTE'),
  'solo authenticated ejecuta propose_order_cancellation(text, text)');
SELECT ok(to_regprocedure('public.cancel_order_internal(uuid, text)') IS NULL
  AND NOT has_function_privilege('authenticated', 'public.cancel_order_internal(uuid, text, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.cancel_order_internal(uuid, text, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.request_refund(uuid, text, text)', 'EXECUTE'),
  'las funciones internas con traceparent siguen bloqueadas a llamadas directas');

SELECT * FROM finish();
ROLLBACK;
