BEGIN;

SELECT plan(6);

-- DB-M1: sweep_order_worker() filtra invoice_purge_queue por attempts < 10.
SELECT ok(
  pg_get_functiondef('public.sweep_order_worker()'::regprocedure) LIKE '%attempts < 10%',
  'sweep_order_worker filtra invoice_purge_queue por attempts < 10'
);

-- DB-M1: idx_invoice_purge_next_retry es un índice parcial sobre attempts < 10.
SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'invoice_purge_queue'
      AND indexname = 'idx_invoice_purge_next_retry'
      AND indexdef LIKE '%WHERE (attempts < 10)%'
  ),
  'idx_invoice_purge_next_retry es un índice parcial WHERE (attempts < 10)'
);

-- DB-M1: purge_expired_data() borra filas agotadas (attempts >= 10) con >30 días sin tocar recientes ni activas.
INSERT INTO public.invoice_purge_queue (path, attempts, next_retry_at)
VALUES
  ('test-v3/exhausted-old.pdf', 10, now() - interval '31 days'),
  ('test-v3/exhausted-recent.pdf', 10, now() - interval '5 days'),
  ('test-v3/retrying-old.pdf', 3, now() - interval '40 days');

SELECT public.purge_expired_data();

SELECT is(
  (SELECT count(*) FROM public.invoice_purge_queue WHERE path = 'test-v3/exhausted-old.pdf'),
  0::bigint,
  'purge_expired_data elimina filas agotadas de invoice_purge_queue con >30 días'
);

SELECT is(
  (SELECT count(*) FROM public.invoice_purge_queue WHERE path = 'test-v3/exhausted-recent.pdf'),
  1::bigint,
  'purge_expired_data conserva filas agotadas recientes (<30 días)'
);

SELECT is(
  (SELECT count(*) FROM public.invoice_purge_queue WHERE path = 'test-v3/retrying-old.pdf'),
  1::bigint,
  'purge_expired_data conserva filas aún con reintentos pendientes (attempts < 10)'
);

SELECT lives_ok(
  $$ SELECT public.sweep_order_worker() $$,
  'sweep_order_worker se ejecuta sin error con filas agotadas en invoice_purge_queue'
);

SELECT * FROM finish();
ROLLBACK;
