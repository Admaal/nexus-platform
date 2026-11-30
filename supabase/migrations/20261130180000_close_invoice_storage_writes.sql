-- Cierra la escritura en el bucket de facturas. Solo el worker (service_role, sin RLS) sube.
-- El proyecto remoto tenía políticas de INSERT y UPDATE con otros nombres que los de las
-- migraciones, así que f1_secure_orders no las borró.

DROP POLICY IF EXISTS "Authenticated upload invoices" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated update invoices" ON storage.objects;

-- Defensa en profundidad: solo PDF y como máximo 1 MiB.
UPDATE storage.buckets
   SET public = false,
       file_size_limit = 1048576,
       allowed_mime_types = ARRAY['application/pdf']
 WHERE id = 'invoices';

-- Guarda: si queda otra política de escritura (otro nombre inesperado), el despliegue falla.
DO $$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(policyname, ', ') INTO v_left
    FROM pg_policies
   WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd <> 'SELECT'
     AND roles && ARRAY['anon', 'authenticated', 'public']::name[];

  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'Quedan políticas de escritura en storage.objects: %', v_left;
  END IF;
END
$$;
