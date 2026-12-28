-- Fase 3b (ADR 0016): un reembolso del asistente por encima de 200 € espera a un operador.
BEGIN;
SELECT plan(38);

DELETE FROM public.agent_turns;
DELETE FROM public.orders;

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data)
VALUES
  ('aaaaaaaa-0000-0000-0000-0000000003ba', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'f3b-a@test.local', '{}'),
  ('bbbbbbbb-0000-0000-0000-0000000003bb', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'f3b-op@test.local', '{"role":"operator"}'),
  ('cccccccc-0000-0000-0000-0000000003bc', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'f3b-c@test.local', '{}');

INSERT INTO public.products (id, name, price) VALUES
  ('00000000-0000-0000-0000-0000000003a1', 'Test Caro', 349.99),
  ('00000000-0000-0000-0000-0000000003a2', 'Test Justo', 200.00)
ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price;

CREATE TEMP TABLE t_orders (name text PRIMARY KEY, order_id uuid);
GRANT ALL ON t_orders TO PUBLIC;
CREATE TEMP TABLE t_p (name text PRIMARY KEY, r jsonb);
GRANT ALL ON t_p TO PUBLIC;

CREATE FUNCTION pg_temp.as_user(uid text, claims jsonb DEFAULT '{}') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', (jsonb_build_object('sub', uid, 'role', 'authenticated') || claims)::text, true);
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
  PERFORM public.confirm_order_payment('evt_' || n, pg_temp.oid(n), 'fake', 'cs_' || n, minor, 'eur');
END $$;
CREATE FUNCTION pg_temp.propose(n text, uid text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.propose_order_cancellation(pg_temp.ref(n));
  RESET ROLE;
  INSERT INTO t_p VALUES (n, r) ON CONFLICT (name) DO NOTHING;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.pid(n text) RETURNS uuid LANGUAGE sql AS $$
  SELECT (r->>'proposal_id')::uuid FROM t_p WHERE name = n;
$$;
CREATE FUNCTION pg_temp.confirm(n text, uid text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM pg_temp.as_user(uid);
  r := public.confirm_agent_proposal(pg_temp.pid(n));
  RESET ROLE;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.decide(n text, uid text, approve boolean, claims jsonb DEFAULT '{}') RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM pg_temp.as_user(uid, claims);
  r := public.decide_agent_approval(pg_temp.pid(n), approve);
  RESET ROLE;
  RETURN r;
END $$;
CREATE FUNCTION pg_temp.pending(uid text) RETURNS SETOF jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.as_user(uid);
  RETURN QUERY SELECT to_jsonb(p) FROM public.list_pending_approvals() p;
  RESET ROLE;
END $$;
CREATE FUNCTION pg_temp.status(n text) RETURNS text LANGUAGE sql AS $$
  SELECT status FROM public.agent_proposals WHERE id = pg_temp.pid(n);
$$;
CREATE FUNCTION pg_temp.order_status(n text) RETURNS text LANGUAGE sql AS $$
  SELECT status FROM public.orders WHERE id = pg_temp.oid(n);
$$;
CREATE FUNCTION pg_temp.refunds(n text) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.refunds WHERE order_id = pg_temp.oid(n);
$$;

\set A '''aaaaaaaa-0000-0000-0000-0000000003ba'''
\set OP '''bbbbbbbb-0000-0000-0000-0000000003bb'''
\set C '''cccccccc-0000-0000-0000-0000000003bc'''

SELECT pg_temp.paid_order('caro', :A, '00000000-0000-0000-0000-0000000003a1', 34999);
SELECT pg_temp.paid_order('caro2', :A, '00000000-0000-0000-0000-0000000003a1', 34999);
SELECT pg_temp.paid_order('boton', :A, '00000000-0000-0000-0000-0000000003a1', 34999);
SELECT pg_temp.paid_order('justo', :C, '00000000-0000-0000-0000-0000000003a2', 20000);
SELECT pg_temp.paid_order('entregado', :C, '00000000-0000-0000-0000-0000000003a1', 34999);

-- ===== proponer avisa de la aprobación =====
SELECT is((pg_temp.propose('caro', :A)->>'needs_approval')::boolean, true, 'proponer más de 200 € avisa de que hará falta un operador');
SELECT is((pg_temp.propose('justo', :C)->>'needs_approval')::boolean, false, 'con 200 € justos no hace falta');

-- ===== la persona confirma =====
SELECT is(pg_temp.confirm('justo', :C), 'cancel-and-refund', 'con 200 € o menos, confirmar reembolsa como hasta ahora');
SELECT is(pg_temp.confirm('caro', :A), 'awaiting-approval', 'con más de 200 €, confirmar deja la propuesta esperando a un operador');
SELECT is(pg_temp.status('caro'), 'awaiting_approval', 'en estado awaiting_approval');
SELECT is(pg_temp.order_status('caro'), 'PENDING', 'sin tocar el pedido');
SELECT is(pg_temp.refunds('caro'), 0, 'ni crear el reembolso');
SELECT is(pg_temp.confirm('caro', :A), 'awaiting-approval', 'confirmar otra vez devuelve lo mismo');
SELECT is(pg_temp.propose('caro', :A)->>'decision', 'awaiting-approval', 'proponer de nuevo dice que ya está en revisión');
SELECT is(pg_temp.propose('caro', :A)->>'proposal_id', NULL, 'sin crear otra propuesta');
SELECT is((SELECT count(*)::int FROM public.agent_proposals WHERE order_id = pg_temp.oid('caro')), 1, 'sigue habiendo una sola');
SELECT pg_temp.as_user(:A);
SELECT is(public.reject_agent_proposal(pg_temp.pid('caro')), 'already-decided', 'la persona ya no puede retirarla: la decide el operador');
RESET ROLE;

-- ===== solo un operador =====
SELECT pg_temp.as_user(:A);
SELECT throws_ok('SELECT * FROM public.list_pending_approvals()', '42501', NULL, 'quien no es operador no ve la cola');
RESET ROLE;
SELECT is(pg_temp.decide('caro', :A, true), 'forbidden', 'ni la aprueba, aunque sea su pedido');
SELECT is(pg_temp.decide('caro', :A, true, '{"app_metadata":{"role":"operator"}}'), 'forbidden',
  'el rol se lee de la cuenta, no de lo que diga el token');
SELECT is(pg_temp.order_status('caro'), 'PENDING', 'y el pedido sigue igual');
SET LOCAL ROLE anon;
SELECT throws_ok('SELECT * FROM public.list_pending_approvals()', '42501', NULL, 'anon no ve la cola');
SELECT throws_ok($$SELECT public.decide_agent_approval('00000000-0000-0000-0000-000000000000', true)$$, '42501', NULL, 'ni decide');
RESET ROLE;
SELECT ok(to_regprocedure('public.cancel_order_internal(uuid)') IS NULL
  AND NOT has_function_privilege('authenticated', 'public.cancel_order_internal(uuid,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.cancel_order_internal(uuid,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.cancel_order_internal(uuid,text,uuid)', 'EXECUTE'),
  'nadie ejecuta cancel_order_internal directamente');

-- ===== la cola del operador =====
SELECT is((SELECT count(*)::int FROM pg_temp.pending(:OP)), 1, 'el operador ve una propuesta en espera');
SELECT is((SELECT p->>'order_ref' FROM pg_temp.pending(:OP) p), pg_temp.ref('caro'), 'con la ref del pedido');
SELECT is((SELECT (p->>'refund_minor')::int FROM pg_temp.pending(:OP) p), 34999, 'el importe');
SELECT is((SELECT p->>'order_status' FROM pg_temp.pending(:OP) p), 'PENDING', 'y el estado actual del pedido');
SELECT ok((SELECT NOT (p::text ILIKE '%@test.local%') AND NOT (p ? 'user_id') FROM pg_temp.pending(:OP) p),
  'sin correo ni id de la persona');

-- ===== aprobar =====
SELECT is(pg_temp.decide('caro', :OP, true), 'cancel-and-refund', 'el operador aprueba y se cancela con reembolso');
SELECT is(pg_temp.status('caro'), 'confirmed', 'la propuesta queda confirmada');
SELECT is((SELECT decided_by FROM public.agent_proposals WHERE id = pg_temp.pid('caro')), :OP::uuid, 'con quién la aprobó');
SELECT is(pg_temp.order_status('caro'), 'REFUNDING', 'el pedido pasa a REFUNDING');
SELECT is(pg_temp.refunds('caro'), 1, 'con un reembolso en la cola');
SELECT is(pg_temp.decide('caro', :OP, true), 'cancel-and-refund', 'aprobar otra vez devuelve lo guardado');
SELECT is(pg_temp.refunds('caro'), 1, 'sin duplicar el reembolso');
SELECT is((SELECT count(*)::int FROM pg_temp.pending(:OP)), 0, 'y sale de la cola');

-- ===== rechazar =====
SELECT pg_temp.propose('caro2', :A);
SELECT is(pg_temp.decide('caro2', :OP, true), 'not-awaiting', 'no se aprueba lo que la persona aún no ha confirmado');
SELECT pg_temp.confirm('caro2', :A);
SELECT is(pg_temp.decide('caro2', :OP, false), 'declined', 'el operador rechaza');
SELECT ok(pg_temp.status('caro2') = 'declined' AND pg_temp.order_status('caro2') = 'PENDING' AND pg_temp.refunds('caro2') = 0,
  'la propuesta queda rechazada y el pedido intacto');

-- ===== entregado mientras esperaba =====
SELECT pg_temp.propose('entregado', :C);
SELECT pg_temp.confirm('entregado', :C);
UPDATE public.shipments SET status = 'DELIVERED' WHERE order_id = pg_temp.oid('entregado');
SELECT is(pg_temp.decide('entregado', :OP, true), 'too-late', 'si se entregó mientras esperaba, aprobar dice too-late');
SELECT is(pg_temp.refunds('entregado'), 0, 'y no reembolsa');

-- ===== el botón sigue directo =====
SELECT pg_temp.as_user(:A);
SELECT is(public.request_order_cancellation(pg_temp.oid('boton')), 'cancel-and-refund',
  'el botón «Cancelar pedido» reembolsa más de 200 € sin esperar');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
