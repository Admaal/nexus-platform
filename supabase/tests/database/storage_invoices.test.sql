BEGIN;
SELECT plan(8);

-- Fixtures: dos usuarios y una factura de A (como superusuario, igual que el worker).
INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'a@test.local'),
  ('bbbbbbbb-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'b@test.local');

INSERT INTO storage.objects (bucket_id, name)
VALUES ('invoices', 'aaaaaaaa-0000-0000-0000-000000000001/propia.pdf');

CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', uid, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

-- ===== configuración =====
SELECT is_empty(
  $$SELECT policyname FROM pg_policies
     WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd <> 'SELECT'
       AND roles && ARRAY['anon', 'authenticated', 'public']::name[]$$,
  'sin políticas de escritura para anon, authenticated ni public');

SELECT ok(
  (SELECT NOT public AND file_size_limit = 1048576 AND allowed_mime_types = ARRAY['application/pdf']
     FROM storage.buckets WHERE id = 'invoices'),
  'bucket privado, solo PDF, 1 MiB');

-- ===== lectura =====
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT is((SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'invoices'
            AND name LIKE 'aaaaaaaa-%'), 1, 'A ve la suya');
RESET ROLE;

SELECT pg_temp.as_user('bbbbbbbb-0000-0000-0000-000000000002');
SELECT is((SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'invoices'
            AND name LIKE 'aaaaaaaa-%'), 0, 'B no ve la de A');
RESET ROLE;

-- ===== escritura =====
SELECT pg_temp.as_user('aaaaaaaa-0000-0000-0000-000000000001');
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('invoices', 'aaaaaaaa-0000-0000-0000-000000000001/subida.pdf')$$,
  '42501', NULL, 'A no sube');
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name)
    VALUES ('invoices', 'bbbbbbbb-0000-0000-0000-000000000002/intrusa.pdf')$$,
  '42501', NULL, 'A no sube en la carpeta de B');

UPDATE storage.objects SET metadata = '{"manipulada": true}'::jsonb
 WHERE bucket_id = 'invoices' AND name = 'aaaaaaaa-0000-0000-0000-000000000001/propia.pdf';
RESET ROLE;

SELECT is(
  (SELECT metadata FROM storage.objects WHERE bucket_id = 'invoices'
     AND name = 'aaaaaaaa-0000-0000-0000-000000000001/propia.pdf'),
  NULL::jsonb, 'A no modifica su factura');

SET LOCAL ROLE anon;
SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name) VALUES ('invoices', 'anon.pdf')$$,
  '42501', NULL, 'anon no sube');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
