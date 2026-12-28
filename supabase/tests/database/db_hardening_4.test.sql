-- Auditoría v2 PR 1 (db_hardening_4): DB-A1, DB-M1..M6, DB-B1..B6 y soporte SQL de EF-A1.
BEGIN;
SELECT plan(42);

\set A  '''aaaaaaaa-0000-4000-8000-000000000401'''
\set B  '''bbbbbbbb-0000-4000-8000-000000000402'''
\set OP '''cccccccc-0000-4000-8000-000000000403'''
\set U4 '''dddddddd-0000-4000-8000-000000000404'''

DELETE FROM public.orders;

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data)
VALUES
  (:A::uuid,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'a4@test.local', '{}'),
  (:B::uuid,  '00000000-0000-0000-8000-000000000000', 'authenticated', 'authenticated', 'b4@test.local', '{}'),
  (:OP::uuid, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'op4@test.local', '{"role":"operator"}'),
  (:U4::uuid, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'u4@test.local', '{}');

INSERT INTO public.products (id, name, price) VALUES
  ('00000000-0000-0000-0000-0000000004a1', 'Estándar', 25.00),
  ('00000000-0000-0000-0000-0000000004a2', 'Caro', 350.00);

CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

-- ===== 1. DB-A1: cupo global 100/24 h desacoplado de AWAITING_PAYMENT y CANCELLED sin pago =====
INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status, created_at)
SELECT 'unpaid' || g || '@test.local', 'Bot', 'Calle 1', '[]'::jsonb, 25.00, :B::uuid, 'CANCELLED', now() - interval '30 minutes'
FROM generate_series(1, 100) g;

SELECT pg_temp.as_user(:A);
-- [1]
SELECT lives_ok(
  $$SELECT public.place_order('[{"product_id":"00000000-0000-0000-0000-0000000004a1","quantity":1}]'::jsonb, 'Ada', 'ada-a1@test.local', 'Calle 1')$$,
  '100 CANCELLED sin pago en 24 h no bloquean place_order'
);
RESET ROLE;
DELETE FROM public.orders;

-- 100 AWAITING_PAYMENT activos no agotan el tope de 100/24 h ni el tope de 200 activos.
INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status, created_at)
SELECT 'aw' || g || '@test.local', 'Bot', 'Calle 1', '[]'::jsonb, 25.00, :B::uuid, 'AWAITING_PAYMENT', now() - interval '30 minutes'
FROM generate_series(1, 100) g;

SELECT pg_temp.as_user(:A);
-- [2]
SELECT lives_ok(
  $$SELECT public.place_order('[{"product_id":"00000000-0000-0000-0000-0000000004a1","quantity":1}]'::jsonb, 'Ada', 'ada-a2@test.local', 'Calle 1')$$,
  '100 AWAITING_PAYMENT activos no bloquean el cupo global de pedidos pagados'
);
RESET ROLE;

-- Llegar a 200 AWAITING_PAYMENT activos sí frena nuevos pedidos hasta que expire_unpaid_orders() los libere.
INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status, created_at)
SELECT 'aw2_' || g || '@test.local', 'Bot', 'Calle 1', '[]'::jsonb, 25.00, :B::uuid, 'AWAITING_PAYMENT', now() - interval '30 minutes'
FROM generate_series(1, 99) g;

SELECT pg_temp.as_user(:U4);
-- [3]
SELECT throws_ok(
  $$SELECT public.place_order('[{"product_id":"00000000-0000-0000-0000-0000000004a1","quantity":1}]'::jsonb, 'U4', 'u4-cap@test.local', 'Calle 1')$$,
  'PT429', 'RATE_LIMITED',
  '200 AWAITING_PAYMENT activos simultáneos activan el tope global independiente'
);
RESET ROLE;

UPDATE public.orders SET created_at = now() - interval '3 hours' WHERE status = 'AWAITING_PAYMENT';
-- [4]
SELECT ok(public.expire_unpaid_orders() >= 200, 'expire_unpaid_orders cancela los AWAITING_PAYMENT caducados');

SELECT pg_temp.as_user(:U4);
-- [5]
SELECT lives_ok(
  $$SELECT public.place_order('[{"product_id":"00000000-0000-0000-0000-0000000004a1","quantity":1}]'::jsonb, 'U4', 'u4-after-exp@test.local', 'Calle 1')$$,
  'tras expirar los 200 AWAITING_PAYMENT, place_order vuelve a aceptar pedidos'
);
RESET ROLE;
DELETE FROM public.orders;

-- 100 CANCELLED que SÍ tuvieron cobro en payments sí cuentan contra el tope de 100/24 h.
WITH ins AS (
  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status, created_at)
  SELECT 'paidcancel' || g || '@test.local', 'Bot', 'Calle 1', '[]'::jsonb, 25.00, :B::uuid, 'CANCELLED', now() - interval '30 minutes'
  FROM generate_series(1, 100) g
  RETURNING id
)
INSERT INTO public.payments (order_id, provider, provider_ref, amount_minor, currency, status)
SELECT id, 'fake', 'cs_paidcancel_' || id::text, 2500, 'eur', 'unmatched' FROM ins;

SELECT pg_temp.as_user(:U4);
-- [6]
SELECT throws_ok(
  $$SELECT public.place_order('[{"product_id":"00000000-0000-0000-0000-0000000004a1","quantity":1}]'::jsonb, 'U4', 'u4-paidcancel@test.local', 'Calle 1')$$,
  'PT429', 'RATE_LIMITED',
  '100 CANCELLED con registro de pago en 24 h sí cuentan en el tope global'
);
RESET ROLE;
DELETE FROM public.orders;

-- ===== 2. DB-M1: active_user_id() en las 6 políticas SELECT de public y en storage.objects =====
CREATE TEMP TABLE t_ids (k text PRIMARY KEY, oid uuid);
GRANT ALL ON t_ids TO PUBLIC;

INSERT INTO public.orders (id, customer_email, customer_name, shipping_address, items, total, user_id, status)
VALUES ('11111111-0000-4000-8000-000000000001', 'rls@test.local', 'Ada', 'Calle 1', '[]'::jsonb, 25.00, :A::uuid, 'COMPLETED');
INSERT INTO t_ids VALUES ('rls_a', '11111111-0000-4000-8000-000000000001');
INSERT INTO public.order_event_steps (order_id, step) VALUES ('11111111-0000-4000-8000-000000000001', 'invoice');
INSERT INTO public.payments (id, order_id, provider, provider_ref, amount_minor, currency, status)
VALUES ('11111111-0000-4000-8000-000000000011', '11111111-0000-4000-8000-000000000001', 'fake', 'cs_rls_a', 2500, 'eur', 'succeeded');
INSERT INTO public.refunds (order_id, payment_id, amount_minor, reason, status)
VALUES ('11111111-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000011', 2500, 'USER_CANCELLED', 'pending');
INSERT INTO public.agent_proposals (order_id, user_id, action, status, refund_minor, expires_at)
VALUES ('11111111-0000-4000-8000-000000000001', :A::uuid, 'cancel_order', 'proposed', 2500, now() + interval '15 minutes');
INSERT INTO storage.objects (bucket_id, name)
VALUES ('invoices', :A || '/11111111-0000-4000-8000-000000000001.pdf');

SELECT pg_temp.as_user(:A);
-- [7]
SELECT ok(
  (SELECT count(*) FROM public.orders WHERE id = '11111111-0000-4000-8000-000000000001') = 1
  AND (SELECT count(*) FROM public.shipments WHERE order_id = '11111111-0000-4000-8000-000000000001') = 1
  AND (SELECT count(*) FROM public.order_event_steps WHERE order_id = '11111111-0000-4000-8000-000000000001') = 1
  AND (SELECT count(*) FROM public.payments WHERE order_id = '11111111-0000-4000-8000-000000000001') = 1
  AND (SELECT count(*) FROM public.refunds WHERE order_id = '11111111-0000-4000-8000-000000000001') = 1
  AND (SELECT count(*) FROM public.agent_proposals WHERE order_id = '11111111-0000-4000-8000-000000000001') = 1
  AND (SELECT count(*) FROM storage.objects WHERE bucket_id = 'invoices' AND name = :A || '/11111111-0000-4000-8000-000000000001.pdf') = 1,
  'usuario activo ve sus propios registros en las 6 tablas y su factura en storage.objects'
);
RESET ROLE;

SELECT pg_temp.as_user(:B);
-- [8]
SELECT ok(
  (SELECT count(*) FROM public.orders WHERE id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.shipments WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.order_event_steps WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.payments WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.refunds WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.agent_proposals WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM storage.objects WHERE bucket_id = 'invoices' AND name = :A || '/11111111-0000-4000-8000-000000000001.pdf') = 0,
  'otro usuario no ve ninguno de los registros ni la factura de A'
);
RESET ROLE;

UPDATE auth.users SET banned_until = now() + interval '1 hour' WHERE id = :A::uuid;
SELECT pg_temp.as_user(:A);
-- [9]
SELECT ok(
  (SELECT count(*) FROM public.orders WHERE id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.shipments WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.order_event_steps WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.payments WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.refunds WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM public.agent_proposals WHERE order_id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM storage.objects WHERE bucket_id = 'invoices' AND name = :A || '/11111111-0000-4000-8000-000000000001.pdf') = 0,
  'usuario baneado ve 0 filas en todas las tablas y en storage.objects'
);
RESET ROLE;

UPDATE auth.users SET banned_until = NULL, deleted_at = now() WHERE id = :A::uuid;
SELECT pg_temp.as_user(:A);
-- [10]
SELECT ok(
  (SELECT count(*) FROM public.orders WHERE id = '11111111-0000-4000-8000-000000000001') = 0
  AND (SELECT count(*) FROM storage.objects WHERE bucket_id = 'invoices' AND name = :A || '/11111111-0000-4000-8000-000000000001.pdf') = 0,
  'usuario borrado lógicamente ve 0 filas en orders y storage.objects'
);
RESET ROLE;

UPDATE auth.users SET deleted_at = NULL WHERE id = :A::uuid;
-- [11]
SELECT ok(
  (SELECT count(*) FROM pg_policies
    WHERE ((schemaname = 'public' AND tablename IN ('orders', 'shipments', 'order_event_steps', 'payments', 'refunds', 'agent_proposals'))
           OR (schemaname = 'storage' AND tablename = 'objects' AND policyname = 'Leer facturas propias'))
      AND qual ~ 'SELECT (public\.)?active_user_id\(\)') = 7,
  'las 7 políticas RLS SELECT usan (SELECT public.active_user_id())'
);

-- ===== 3. DB-M2: stripe_events de pedidos vivos + confirm_order_payment en REFUNDING/REFUNDED =====
INSERT INTO public.orders (id, customer_email, customer_name, shipping_address, items, total, user_id, status, created_at)
VALUES
  ('22222222-0000-4000-8000-000000000001', 'keep@test.local', 'Keep', 'Calle 1', '[]'::jsonb, 25.00, :A::uuid, 'REFUNDING', now() - interval '35 days'),
  ('22222222-0000-4000-8000-000000000002', 'drop@test.local', 'Drop', 'Calle 1', '[]'::jsonb, 25.00, :A::uuid, 'COMPLETED', now() - interval '35 days');
INSERT INTO public.payments (order_id, provider, provider_ref, amount_minor, currency, status)
VALUES ('22222222-0000-4000-8000-000000000001', 'stripe', 'cs_ref_orig', 2500, 'eur', 'succeeded');
INSERT INTO public.stripe_events (event_id, type, order_id, received_at)
VALUES
  ('evt_keep_old', 'checkout.session.completed', '22222222-0000-4000-8000-000000000001', now() - interval '35 days'),
  ('evt_drop_old', 'checkout.session.completed', '22222222-0000-4000-8000-000000000002', now() - interval '35 days');

SELECT public.purge_expired_data();
-- [12]
SELECT ok(
  EXISTS (SELECT 1 FROM public.stripe_events WHERE event_id = 'evt_keep_old'),
  'purge_expired_data conserva stripe_events de pedidos preservados'
);
-- [13]
SELECT ok(
  NOT EXISTS (SELECT 1 FROM public.stripe_events WHERE event_id = 'evt_drop_old'),
  'purge_expired_data borra stripe_events de pedidos ya eliminados'
);

-- [14]
SELECT is(
  public.confirm_order_payment('evt_ref_dup1', '22222222-0000-4000-8000-000000000001', 'stripe', 'cs_ref_orig', 2500, 'eur'),
  'duplicate',
  'confirm_order_payment devuelve duplicate en REFUNDING si provider_ref coincide'
);
-- [15]
SELECT is(
  public.confirm_order_payment('evt_ref_other1', '22222222-0000-4000-8000-000000000001', 'stripe', 'cs_ref_other', 2500, 'eur'),
  'not-payable',
  'confirm_order_payment devuelve not-payable en REFUNDING con otro provider_ref'
);
UPDATE public.orders SET status = 'REFUNDED' WHERE id = '22222222-0000-4000-8000-000000000001';
-- [16]
SELECT is(
  public.confirm_order_payment('evt_ref_dup2', '22222222-0000-4000-8000-000000000001', 'stripe', 'cs_ref_orig', 2500, 'eur'),
  'duplicate',
  'confirm_order_payment devuelve duplicate en REFUNDED si provider_ref coincide'
);
-- [17]
SELECT is(
  public.confirm_order_payment('evt_ref_other2', '22222222-0000-4000-8000-000000000001', 'stripe', 'cs_ref_other2', 2500, 'eur'),
  'not-payable',
  'confirm_order_payment devuelve not-payable en REFUNDED con otro provider_ref'
);

-- ===== 4. DB-M3: decide_agent_approval(pid, NULL) =====
INSERT INTO public.orders (id, customer_email, customer_name, shipping_address, items, total, user_id, status)
VALUES ('33333333-0000-4000-8000-000000000001', 'appr@test.local', 'Ada', 'Calle 1', '[]'::jsonb, 350.00, :A::uuid, 'PENDING');
INSERT INTO public.agent_proposals (id, order_id, user_id, action, status, refund_minor, expires_at, awaiting_since)
VALUES ('33333333-0000-4000-8000-000000000099', '33333333-0000-4000-8000-000000000001', :A::uuid, 'cancel_order', 'awaiting_approval', 35000, now() + interval '15 minutes', now());

SELECT pg_temp.as_user(:OP);
-- [18]
SELECT throws_ok(
  $$SELECT public.decide_agent_approval('33333333-0000-4000-8000-000000000099', NULL)$$,
  '22023', 'INVALID_ARGUMENT',
  'decide_agent_approval rechaza p_approve IS NULL con 22023'
);
RESET ROLE;
-- [19]
SELECT is(
  (SELECT status FROM public.agent_proposals WHERE id = '33333333-0000-4000-8000-000000000099'),
  'awaiting_approval',
  'y la propuesta sigue en awaiting_approval'
);
SELECT pg_temp.as_user(:A);
-- [20]
SELECT is(
  public.decide_agent_approval('33333333-0000-4000-8000-000000000099', NULL),
  'forbidden',
  'un no-operador sigue recibiendo forbidden incluso con p_approve NULL'
);
RESET ROLE;

-- ===== 5. DB-M5 + EF-A1 SQL: índices, GRANT UPDATE, SKIP LOCKED y búsqueda UUID sargable =====
-- [21]
SELECT ok(
  to_regclass('public.idx_orders_awaiting_created') IS NOT NULL
  AND to_regclass('public.idx_orders_awaiting_user') IS NOT NULL
  AND to_regclass('public.idx_invoice_purge_next_retry') IS NOT NULL
  AND has_table_privilege('service_role', 'public.invoice_purge_queue', 'UPDATE'),
  'existen los índices parciales/reintentos y service_role tiene UPDATE en invoice_purge_queue'
);
-- [22]
SELECT ok(
  pg_get_functiondef('public.expire_unpaid_orders()'::regprocedure) ILIKE '%FOR UPDATE SKIP LOCKED%',
  'expire_unpaid_orders usa FOR UPDATE SKIP LOCKED'
);

INSERT INTO public.orders (id, customer_email, customer_name, shipping_address, items, total, user_id, status)
VALUES
  ('abcdef01-0000-4000-8000-000000000001', 'ref1@test.local', 'Ada', 'Calle 1', '[]'::jsonb, 25.00, :A::uuid, 'AWAITING_PAYMENT'),
  ('deadbeef-0000-4000-8000-000000000001', 'dup1@test.local', 'Ada', 'Calle 1', '[]'::jsonb, 25.00, :A::uuid, 'AWAITING_PAYMENT'),
  ('deadbeef-0000-4000-8000-000000000002', 'dup2@test.local', 'Ada', 'Calle 1', '[]'::jsonb, 25.00, :A::uuid, 'AWAITING_PAYMENT');

SELECT pg_temp.as_user(:A);
-- [23]
SELECT is(
  public.propose_order_cancellation('abcdef01')->>'decision',
  'cancel-unpaid',
  'propose_order_cancellation localiza el pedido único por rango UUID sargable'
);
-- [24]
SELECT is(
  public.propose_order_cancellation('DEADBEEF')->>'decision',
  'order-not-found',
  'propose_order_cancellation devuelve order-not-found ante colisión de prefijo'
);
RESET ROLE;

-- ===== 6. DB-M6: preservar invoice_path determinista al desvincular user_id =====
INSERT INTO public.orders (id, customer_email, customer_name, shipping_address, items, total, user_id, status, invoice_path)
VALUES
  ('44444444-0000-4000-8000-000000000001', 'unlink1@test.local', 'U4', 'Calle 1', '[]'::jsonb, 25.00, :U4::uuid, 'COMPLETED', NULL),
  ('44444444-0000-4000-8000-000000000002', 'unlink2@test.local', 'U4', 'Calle 1', '[]'::jsonb, 25.00, :U4::uuid, 'COMPLETED', 'custom/path.pdf');

DELETE FROM auth.users WHERE id = :U4::uuid;
-- [25]
SELECT is(
  (SELECT invoice_path FROM public.orders WHERE id = '44444444-0000-4000-8000-000000000001'),
  :U4 || '/44444444-0000-4000-8000-000000000001.pdf',
  'borrar auth.users fija invoice_path determinista cuando era NULL'
);
DELETE FROM public.orders WHERE id = '44444444-0000-4000-8000-000000000001';
-- [26]
SELECT ok(
  EXISTS (SELECT 1 FROM public.invoice_purge_queue WHERE path = :U4 || '/44444444-0000-4000-8000-000000000001.pdf'),
  'al borrar después el pedido, su PDF entra en invoice_purge_queue'
);
-- [27]
SELECT is(
  (SELECT invoice_path FROM public.orders WHERE id = '44444444-0000-4000-8000-000000000002'),
  'custom/path.pdf',
  'borrar auth.users no sobrescribe un invoice_path ya guardado'
);

-- ===== 7. DB-B1..B4: privilegios, constraints, BIGINT y sobrecargas eliminadas =====
-- [28]
SELECT ok(
  NOT has_function_privilege('anon', 'public.enqueue_order_event(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.enqueue_order_event(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.enqueue_order_event(uuid)', 'EXECUTE'),
  'enqueue_order_event(uuid) revocada a anon, authenticated y service_role'
);
-- [29]
SELECT ok(
  to_regprocedure('public.cancel_order_internal(uuid)') IS NULL
  AND to_regprocedure('public.cancel_order_internal(uuid,text)') IS NULL
  AND to_regprocedure('public.cancel_order_internal(uuid,text,uuid)') IS NOT NULL,
  'solo sobrevive la sobrecarga canónica cancel_order_internal(uuid,text,uuid)'
);
-- [30]
SELECT throws_ok(
  $$INSERT INTO public.products (name, price) VALUES ('BadScale', 10.125)$$,
  '23514', NULL,
  'products.price rechaza más de 2 decimales'
);
-- [31]
SELECT throws_ok(
  $$INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status)
    VALUES ('s@test.local', 'S', 'Calle 1', '[]'::jsonb, 10.125, NULL, 'AWAITING_PAYMENT')$$,
  '23514', NULL,
  'orders.total rechaza más de 2 decimales'
);
-- [32]
SELECT throws_ok(
  $$INSERT INTO public.agent_turns (user_id, ip_hash) VALUES ('aaaaaaaa-0000-4000-8000-000000000401', 'no-hex')$$,
  '23514', NULL,
  'agent_turns.ip_hash rechaza cadenas que no sean SHA-256 hex'
);
-- [33]
INSERT INTO public.payments (id, order_id, provider, provider_ref, amount_minor, currency, status)
VALUES ('33333333-0000-4000-8000-000000000011', '33333333-0000-4000-8000-000000000001', 'fake', 'cs_ref_chk', 35000, 'eur', 'succeeded');
SELECT throws_ok(
  $$INSERT INTO public.refunds (order_id, payment_id, amount_minor, reason, status, provider_refund_id, completed_at)
    VALUES ('33333333-0000-4000-8000-000000000001', '33333333-0000-4000-8000-000000000011', 100, 'USER_CANCELLED', 'succeeded', NULL, now())$$,
  '23514', NULL,
  'refunds succeeded exige provider_refund_id no vacío'
);
-- [34]
SELECT throws_ok(
  $$INSERT INTO public.refunds (order_id, payment_id, amount_minor, reason, status, provider_refund_id, completed_at)
    VALUES ('33333333-0000-4000-8000-000000000001', '33333333-0000-4000-8000-000000000011', 100, 'USER_CANCELLED', 'succeeded', 're_1', NULL)$$,
  '23514', NULL,
  'refunds succeeded exige completed_at'
);
-- [35]
SELECT ok(
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (table_name, column_name) IN (
        ('payments', 'amount_minor'),
        ('refunds', 'amount_minor'),
        ('agent_proposals', 'refund_minor')
      )
      AND data_type = 'bigint') = 3
  AND to_regprocedure('public.confirm_order_payment(text,uuid,text,text,bigint,text)') IS NOT NULL,
  'columnas *_minor y confirm_order_payment usan BIGINT'
);

-- ===== 8. DB-B6: bordes de db_hardening_3 =====
UPDATE auth.users SET banned_until = now() + interval '1 hour' WHERE id = :A::uuid;
SELECT pg_temp.as_user(:A);
-- [36]
SELECT throws_ok(
  $$SELECT public.request_order_processing('33333333-0000-4000-8000-000000000001')$$,
  'P0002', 'ORDER_NOT_FOUND',
  'request_order_processing rechaza usuario baneado'
);
RESET ROLE;

UPDATE auth.users SET banned_until = NULL, deleted_at = now() WHERE id = :A::uuid;
SELECT pg_temp.as_user(:A);
-- [37]
SELECT ok(
  public.confirm_agent_proposal('33333333-0000-4000-8000-000000000099') = 'not-found'
  AND public.reject_agent_proposal('33333333-0000-4000-8000-000000000099') = 'not-found',
  'confirm/reject_agent_proposal devuelven not-found a usuario borrado lógicamente'
);
RESET ROLE;

UPDATE auth.users SET deleted_at = NULL WHERE id = :A::uuid;
INSERT INTO public.agent_proposals (id, order_id, user_id, action, status, refund_minor, expires_at)
VALUES ('55555555-0000-4000-8000-000000000001', 'abcdef01-0000-4000-8000-000000000001', :A::uuid, 'cancel_order', 'proposed', 0, now() - interval '1 minute')
ON CONFLICT DO NOTHING;
-- Expiramos la propuesta abierta previa de abcdef01 si existía y creamos una ya caducada.
UPDATE public.agent_proposals SET status = 'expired' WHERE order_id = 'abcdef01-0000-4000-8000-000000000001' AND id <> '55555555-0000-4000-8000-000000000001';
INSERT INTO public.agent_proposals (id, order_id, user_id, action, status, refund_minor, expires_at)
VALUES ('55555555-0000-4000-8000-000000000001', 'abcdef01-0000-4000-8000-000000000001', :A::uuid, 'cancel_order', 'proposed', 0, now() - interval '1 minute')
ON CONFLICT (id) DO UPDATE SET status = 'proposed', expires_at = now() - interval '1 minute';

SELECT pg_temp.as_user(:A);
-- [38]
SELECT is(
  public.reject_agent_proposal('55555555-0000-4000-8000-000000000001'),
  'expired',
  'reject_agent_proposal devuelve expired si expires_at ya venció'
);
RESET ROLE;

-- [39]
SELECT throws_ok(
  $$SELECT public.telemetry_rate_ok('   ', 10, 60)$$,
  '22023', 'INVALID_ARGUMENT',
  'telemetry_rate_ok rechaza truck_id en blanco'
);
-- [40]
SELECT throws_ok(
  $$SELECT public.telemetry_rate_ok('demo-truck-1', -1, 60)$$,
  '22023', 'INVALID_ARGUMENT',
  'telemetry_rate_ok rechaza límite negativo'
);
-- [41]
SELECT throws_ok(
  $$SELECT public.telemetry_rate_ok('demo-truck-1', 10, 0)$$,
  '22023', 'INVALID_ARGUMENT',
  'telemetry_rate_ok rechaza ventana <= 0'
);

-- [42]
SELECT pgmq.send('order_events', jsonb_build_object('type', 'order.created', 'order_id', '33333333-0000-4000-8000-000000000001')) AS msg_id INTO TEMP TABLE t_dlq_msg;
SELECT public.worker_dead_letter(
  (SELECT msg_id FROM t_dlq_msg),
  jsonb_build_object('type', 'order.created', 'order_id', '33333333-0000-4000-8000-000000000001'),
  NULL,
  repeat('x', 700)
);
SELECT ok(
  (SELECT status = 'FAILED' AND failure_reason IS NOT NULL AND char_length(failure_reason) = 500
     FROM public.orders WHERE id = '33333333-0000-4000-8000-000000000001'),
  'worker_dead_letter maneja NULL y trunca failure_reason a 500 caracteres'
);

SELECT * FROM finish();
ROLLBACK;
