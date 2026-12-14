BEGIN;
SELECT plan(44);

DELETE FROM public.agent_turns;
DELETE FROM public.orders;

INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES
  ('aaaaaaaa-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'agent-a@test.local'),
  ('bbbbbbbb-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'agent-b@test.local'),
  ('cccccccc-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'agent-c@test.local');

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
CREATE FUNCTION pg_temp.ref(n text) RETURNS text LANGUAGE sql AS $$
  SELECT upper(split_part(pg_temp.oid(n)::text, '-', 1));
$$;
CREATE FUNCTION pg_temp.new_order(n text, uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.as_user(uid);
  INSERT INTO t_orders SELECT n, public.place_order(
    '[{"product_id":"00000000-0000-0000-0000-0000000000a1","quantity":1}]'::jsonb, 'Ada', 'ada@test.local', 'Calle 1');
  RESET ROLE;
END $$;
CREATE FUNCTION pg_temp.paid(n text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.confirm_order_payment('evt_' || n, pg_temp.oid(n), 'fake', 'cs_' || n, 1999, 'eur');
END $$;
CREATE FUNCTION pg_temp.propose(ref text, uid text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.propose_order_cancellation(ref);
  RESET ROLE;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.confirm(p uuid, uid text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.confirm_agent_proposal(p);
  RESET ROLE;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.reject(p uuid, uid text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.reject_agent_proposal(p);
  RESET ROLE;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.start_turn(uid text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.start_agent_turn();
  RESET ROLE;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.proposals(n text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.agent_proposals WHERE order_id = pg_temp.oid(n);
$$;
CREATE FUNCTION pg_temp.refunds(n text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.refunds WHERE order_id = pg_temp.oid(n);
$$;

\set A '''aaaaaaaa-0000-0000-0000-00000000000a'''
\set B '''bbbbbbbb-0000-0000-0000-00000000000b'''
-- C tiene sus propios pedidos: place_order limita los pedidos por persona y hora.
\set C '''cccccccc-0000-0000-0000-00000000000c'''

-- ===== proponer =====
SELECT pg_temp.new_order('paid', :A);
SELECT pg_temp.paid('paid');

SELECT is(pg_temp.propose(pg_temp.ref('paid'), :B)->>'decision', 'order-not-found',
  'B no puede proponer cancelar el pedido de A');
SELECT is(pg_temp.proposals('paid'), 0, 'y no se crea ninguna propuesta');

SELECT is(pg_temp.propose('no-es-ref', :A)->>'decision', 'order-not-found',
  'una ref con formato raro no encuentra nada');

CREATE TEMP TABLE t_p AS SELECT pg_temp.propose(lower(pg_temp.ref('paid')), :A) AS r;
GRANT ALL ON t_p TO PUBLIC;
SELECT is((SELECT r->>'decision' FROM t_p), 'cancel-and-refund', 'A propone cancelar su pedido pagado (ref sin distinguir mayúsculas)');
SELECT is((SELECT (r->>'refund_minor')::int FROM t_p), 1999, 'con el importe cobrado, sacado de la BD');
SELECT is((SELECT r->>'order_ref' FROM t_p), pg_temp.ref('paid'), 'devuelve la ref del pedido');
SELECT ok((SELECT (r->>'expires_at')::timestamptz BETWEEN now() + interval '14 minutes' AND now() + interval '16 minutes' FROM t_p),
  'la propuesta caduca a los 15 minutos');
SELECT is((SELECT status FROM public.orders WHERE id = pg_temp.oid('paid')), 'PENDING', 'proponer no cambia el pedido');
SELECT is(pg_temp.refunds('paid'), 0, 'ni crea reembolsos');

SELECT is(pg_temp.propose(pg_temp.ref('paid'), :A)->>'proposal_id', (SELECT r->>'proposal_id' FROM t_p),
  'proponer otra vez devuelve la misma propuesta');
SELECT is(pg_temp.proposals('paid'), 1, 'y sigue habiendo una sola');

-- ===== confirmar =====
SELECT is(pg_temp.confirm((SELECT (r->>'proposal_id')::uuid FROM t_p), :B), 'not-found',
  'B no puede confirmar la propuesta de A');
SELECT is((SELECT status FROM public.orders WHERE id = pg_temp.oid('paid')), 'PENDING', 'y el pedido sigue intacto');

SELECT is(pg_temp.confirm((SELECT (r->>'proposal_id')::uuid FROM t_p), :A), 'cancel-and-refund',
  'A confirma y se cancela con reembolso');
SELECT is((SELECT status FROM public.orders WHERE id = pg_temp.oid('paid')), 'REFUNDING', 'el pedido queda reembolsándose');
SELECT is(pg_temp.refunds('paid'), 1, 'con un reembolso');
SELECT is((SELECT status || '/' || result FROM public.agent_proposals WHERE id = (SELECT (r->>'proposal_id')::uuid FROM t_p)),
  'confirmed/cancel-and-refund', 'la propuesta queda confirmada con su resultado');

SELECT is(pg_temp.confirm((SELECT (r->>'proposal_id')::uuid FROM t_p), :A), 'cancel-and-refund',
  'confirmar otra vez devuelve el mismo resultado');
SELECT is(pg_temp.refunds('paid'), 1, 'sin un segundo reembolso');
SELECT is((SELECT count(*)::int FROM pgmq.q_order_events
            WHERE message->>'order_id' = pg_temp.oid('paid')::text AND message->>'type' = 'refund.requested'), 1,
  'ni un segundo mensaje en la cola');

SELECT is(pg_temp.propose(pg_temp.ref('paid'), :A)->>'decision', 'already-cancelled',
  'un pedido ya cancelado no admite otra propuesta');

-- ===== pedido sin pagar =====
SELECT pg_temp.new_order('unpaid', :A);
SELECT is(pg_temp.propose(pg_temp.ref('unpaid'), :A)->>'refund_minor', '0', 'sin pagar, no hay nada que devolver');

-- ===== entregado =====
SELECT pg_temp.new_order('delivered', :A);
SELECT pg_temp.paid('delivered');
UPDATE public.shipments SET status = 'DELIVERED' WHERE order_id = pg_temp.oid('delivered');
SELECT is(pg_temp.propose(pg_temp.ref('delivered'), :A)->>'decision', 'too-late', 'tras la entrega es tarde');
SELECT is(pg_temp.proposals('delivered'), 0, 'y no se crea propuesta');

-- ===== rechazar y caducar =====
SELECT pg_temp.new_order('rej', :C);
SELECT pg_temp.paid('rej');
CREATE TEMP TABLE t_rej AS SELECT (pg_temp.propose(pg_temp.ref('rej'), :C)->>'proposal_id')::uuid AS id;
GRANT ALL ON t_rej TO PUBLIC;
SELECT is(pg_temp.reject((SELECT id FROM t_rej), :B), 'not-found', 'B no puede rechazar la propuesta de C');
SELECT is(pg_temp.reject((SELECT id FROM t_rej), :C), 'rejected', 'C rechaza la propuesta');
SELECT is(pg_temp.confirm((SELECT id FROM t_rej), :C), 'already-decided', 'una propuesta rechazada no se confirma');
SELECT is((SELECT status FROM public.orders WHERE id = pg_temp.oid('rej')), 'PENDING', 'y el pedido sigue intacto');

SELECT pg_temp.new_order('exp', :C);
SELECT pg_temp.paid('exp');
CREATE TEMP TABLE t_exp AS SELECT (pg_temp.propose(pg_temp.ref('exp'), :C)->>'proposal_id')::uuid AS id;
GRANT ALL ON t_exp TO PUBLIC;
UPDATE public.agent_proposals SET expires_at = now() - interval '1 second' WHERE id = (SELECT id FROM t_exp);
SELECT is(pg_temp.confirm((SELECT id FROM t_exp), :C), 'expired', 'una propuesta caducada no se confirma');
SELECT is((SELECT status FROM public.orders WHERE id = pg_temp.oid('exp')), 'PENDING', 'y el pedido sigue intacto');
SELECT isnt(pg_temp.propose(pg_temp.ref('exp'), :C)->>'proposal_id', (SELECT id::text FROM t_exp),
  'tras caducar, proponer crea una propuesta nueva');

-- ===== cuota =====
SELECT is(pg_temp.start_turn(:A)->>'decision', 'ok', 'el primer turno pasa');
SELECT ok((pg_temp.start_turn(:A)->>'turn_id') IS NOT NULL, 'y devuelve el turno para auditarlo');
INSERT INTO public.agent_turns (user_id, created_at)
SELECT :A::uuid, now() - interval '1 hour' FROM generate_series(1, 18);
SELECT is(pg_temp.start_turn(:A)->>'decision', 'rate-limited', 'al pasar de 20 turnos en 24 h se corta');
SELECT is(pg_temp.start_turn(:B)->>'decision', 'ok', 'B tiene sus propios turnos');
INSERT INTO public.agent_turns (user_id, created_at)
SELECT :B::uuid, now() - interval '25 hours' FROM generate_series(1, 30);
SELECT is(pg_temp.start_turn(:B)->>'decision', 'ok', 'los turnos de hace más de 24 h no cuentan');
INSERT INTO public.agent_turns (user_id, created_at)
SELECT :B::uuid, date_trunc('day', now()) FROM generate_series(1, 300);
SELECT is(pg_temp.start_turn(:A)->>'decision', 'daily-cap', 'el tope diario global corta a todo el mundo');

-- ===== lectura propia =====
CREATE FUNCTION pg_temp.visible_proposals(uid text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM pg_temp.as_user(uid);
  SELECT count(*)::int INTO n FROM public.agent_proposals WHERE order_id = pg_temp.oid('paid');
  RESET ROLE;
  RETURN n;
END $$;
SELECT is(pg_temp.visible_proposals(:B), 0, 'B no ve las propuestas de A');
SELECT ok(has_table_privilege('service_role', 'public.agent_turns', 'UPDATE'), 'service_role escribe la auditoría');

-- ===== permisos =====
SELECT ok(NOT has_function_privilege('anon', 'public.propose_order_cancellation(text)', 'EXECUTE'), 'anon no propone');
SELECT ok(NOT has_function_privilege('anon', 'public.confirm_agent_proposal(uuid)', 'EXECUTE'), 'anon no confirma');
SELECT ok(NOT has_function_privilege('anon', 'public.start_agent_turn()', 'EXECUTE'), 'anon no gasta turnos');
SELECT ok(NOT has_table_privilege('authenticated', 'public.agent_turns', 'INSERT')
       AND NOT has_table_privilege('authenticated', 'public.agent_turns', 'SELECT'),
  'authenticated no lee ni escribe la auditoría');
SELECT ok(NOT has_table_privilege('authenticated', 'public.agent_proposals', 'INSERT')
       AND NOT has_table_privilege('authenticated', 'public.agent_proposals', 'UPDATE'),
  'authenticated no escribe propuestas directamente');

SELECT * FROM finish();
ROLLBACK;
