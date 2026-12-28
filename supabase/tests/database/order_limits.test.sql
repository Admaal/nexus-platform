BEGIN;
SELECT plan(30);

-- El tope global cuenta todos los pedidos: se parte de cero (la transaccion se revierte).
DELETE FROM public.orders;

INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'a@test.local'),
  ('bbbbbbbb-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'b@test.local'),
  ('cccccccc-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'c@test.local');

INSERT INTO public.products (id, name, price)
SELECT ('00000000-0000-0000-0001-' || lpad(g::text, 12, '0'))::uuid, 'lim-' || lpad(g::text, 2, '0'), 1
FROM generate_series(1, 21) g;

CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

-- SQL de una llamada a place_order con n lineas distintas.
CREATE FUNCTION pg_temp.call(p_name text, p_email text, p_address text, p_lines int DEFAULT 1)
RETURNS text LANGUAGE sql AS $$
  SELECT format('SELECT public.place_order(%L::jsonb, %L, %L, %L)',
    (SELECT jsonb_agg(jsonb_build_object(
       'product_id', '00000000-0000-0000-0001-' || lpad(g::text, 12, '0'), 'quantity', 1))
     FROM generate_series(1, p_lines) g),
    p_name, p_email, p_address);
$$;

-- Pedidos ya existentes, insertados como superusuario (completados para probar cuotas por ventana).
CREATE FUNCTION pg_temp.seed(p_user uuid, p_count int, p_email text, p_age interval)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status, created_at)
  SELECT coalesce(p_email, 'seed' || g || '@test.local'), 'Seed', 'Calle 1', '[]'::jsonb, 1, p_user, 'COMPLETED', now() - p_age
  FROM generate_series(1, p_count) g;
$$;

CREATE TEMP TABLE t_sql (k text PRIMARY KEY, q text);
GRANT ALL ON t_sql TO PUBLIC;
INSERT INTO t_sql VALUES
  ('21_lineas',     pg_temp.call('Ada', 'v@test.local', 'Calle 1', 21)),
  ('20_lineas',     pg_temp.call('Ada', 'v@test.local', 'Calle 1', 20)),
  ('repetido',      format('SELECT public.place_order(%L::jsonb, %L, %L, %L)',
                      '[{"product_id":"00000000-0000-0000-0001-000000000001","quantity":1},{"product_id":"00000000-0000-0000-0001-000000000001","quantity":1}]',
                      'Ada', 'v@test.local', 'Calle 1')),
  ('nombre_1',      pg_temp.call('  A  ', 'v@test.local', 'Calle 1')),
  ('nombre_81',     pg_temp.call(repeat('a', 81), 'v@test.local', 'Calle 1')),
  ('nombre_ctrl',   pg_temp.call(E'Ada\nLovelace', 'v@test.local', 'Calle 1')),
  ('nombre_null',   pg_temp.call(NULL, 'v@test.local', 'Calle 1')),
  ('limites_min',   pg_temp.call('Al', 'v@test.local', 'Calle')),
  ('limites_max',   pg_temp.call(repeat('a', 80), repeat('a', 243) || '@test.local', repeat('c', 200))),
  ('email_255',     pg_temp.call('Ada', repeat('a', 244) || '@test.local', 'Calle 1')),
  ('email_formato', pg_temp.call('Ada', 'no-es-un-email', 'Calle 1')),
  ('dir_4',         pg_temp.call('Ada', 'v@test.local', '  abcd  ')),
  ('dir_201',       pg_temp.call('Ada', 'v@test.local', repeat('c', 201))),
  ('dir_ctrl',      pg_temp.call('Ada', 'v@test.local', E'Calle 1\tbis')),
  ('uno',           pg_temp.call('Ada', 'uno@test.local', 'Calle 1')),
  ('cantidad_100',  format('SELECT public.place_order(%L::jsonb, %L, %L, %L)',
                      '[{"product_id":"00000000-0000-0000-0001-000000000001","quantity":100}]',
                      'Ada', 'v@test.local', 'Calle 1')),
  ('cantidad_101',  format('SELECT public.place_order(%L::jsonb, %L, %L, %L)',
                      '[{"product_id":"00000000-0000-0000-0001-000000000001","quantity":101}]',
                      'Ada', 'v@test.local', 'Calle 1')),
  ('victima',       pg_temp.call('Ada', 'Victima@Test.local', 'Calle 1'));

-- ===== tamaño y formato =====
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = '21_lineas'), '22023', 'TOO_MANY_LINES', '21 lineas se rechazan');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = '20_lineas'), '20 lineas se aceptan');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'repetido'), '22023', 'DUPLICATE_PRODUCT', 'un producto repetido se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'nombre_1'), '22023', 'INVALID_NAME', 'nombre de 1 caracter (sin espacios) se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'nombre_81'), '22023', 'INVALID_NAME', 'nombre de 81 caracteres se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'nombre_ctrl'), '22023', 'INVALID_NAME', 'nombre con salto de linea se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'nombre_null'), '22023', 'INVALID_NAME', 'nombre nulo se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'email_255'), '22023', 'INVALID_EMAIL', 'email de 255 caracteres se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'email_formato'), '22023', 'INVALID_EMAIL', 'email mal formado se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'dir_4'), '22023', 'INVALID_ADDRESS', 'direccion de 4 caracteres se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'dir_201'), '22023', 'INVALID_ADDRESS', 'direccion de 201 caracteres se rechaza');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'dir_ctrl'), '22023', 'INVALID_ADDRESS', 'direccion con tabulador se rechaza');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'limites_min'), 'los minimos exactos se aceptan');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'limites_max'), 'los maximos exactos se aceptan');
RESET ROLE;
DELETE FROM public.orders;

SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'cantidad_101'), '22023', 'INVALID_QUANTITY', '101 unidades se rechazan');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'cantidad_100'), '100 unidades se aceptan');
RESET ROLE;
DELETE FROM public.orders;

-- ===== por usuario: 3 en 10 minutos =====
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), '1er pedido');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), '2o pedido');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), '3er pedido');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'PT429', 'RATE_LIMITED', 'el 4o en 10 minutos se rechaza');
RESET ROLE;

SELECT pg_temp.as_user('bbbbbbbb-0000-0000-0000-000000000002');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'el limite de A no bloquea a B');
RESET ROLE;

UPDATE public.orders SET status = 'COMPLETED', created_at = now() - interval '11 minutes';
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'pasados 10 minutos A vuelve a pedir');
RESET ROLE;
DELETE FROM public.orders;

-- ===== por usuario: 10 en 24 horas =====
SELECT pg_temp.seed('aaaaaaaa-0000-0000-0000-000000000001', 9, NULL, interval '1 hour');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'el 10o del dia se acepta');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'PT429', 'RATE_LIMITED', 'el 11o del dia se rechaza');
RESET ROLE;

UPDATE public.orders SET created_at = now() - interval '25 hours';
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'pasadas 24 horas A vuelve a pedir');
RESET ROLE;
DELETE FROM public.orders;

-- ===== por email destinatario: 5 en 24 horas, entre identidades =====
SELECT pg_temp.seed('bbbbbbbb-0000-0000-0000-000000000002', 4, 'victima@test.local', interval '1 hour');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'victima'), 'el 5o pedido al mismo email se acepta');
RESET ROLE;
SELECT pg_temp.as_user('cccccccc-0000-0000-0000-000000000003');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'victima'), 'PT429', 'RATE_LIMITED',
  'el 6o al mismo email se rechaza aunque sea otra identidad y otras mayusculas');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'otro destinatario sigue disponible');
RESET ROLE;
DELETE FROM public.orders;

-- ===== global: 100 en 24 horas (pedidos pagados/procesados) =====
SELECT pg_temp.seed('bbbbbbbb-0000-0000-0000-000000000002', 99, NULL, interval '1 hour');
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT lives_ok((SELECT q FROM t_sql WHERE k = 'uno'), 'el pedido 100 del dia se acepta');
RESET ROLE;
UPDATE public.orders SET status = 'COMPLETED' WHERE status = 'AWAITING_PAYMENT';
SELECT pg_temp.as_user('cccccccc-0000-0000-0000-000000000003');
SELECT throws_ok((SELECT q FROM t_sql WHERE k = 'victima'), 'PT429', 'RATE_LIMITED', 'el 101 del dia se rechaza');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
