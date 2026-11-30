-- Limites de pedidos, reproceso acotado y retencion de datos (ADR 0009).
-- Reversion: supabase/rollbacks/20261130220000_order_limits_and_retention.down.sql

-- ========== Columnas e indices ==========
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS redrive_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_redrive_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_orders_user_created ON public.orders (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_email_created ON public.orders (lower(customer_email), created_at);
CREATE INDEX IF NOT EXISTS idx_orders_created ON public.orders (created_at);

-- ========== place_order con limites ==========
-- Tamaños: espejo de ORDER_LIMITS (packages/domain/src/limits.ts) y MAX_LINE_QUANTITY (cart.ts).
-- Frecuencia: solo en servidor. El login anonimo permite estrenar usuario, por eso ademas
-- del tope por usuario hay uno por destinatario del correo y otro global.
CREATE OR REPLACE FUNCTION public.place_order(
  p_items jsonb,
  p_customer_name text,
  p_customer_email text,
  p_shipping_address text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_name text := btrim(coalesce(p_customer_name, ''));
  v_email text := btrim(coalesce(p_customer_email, ''));
  v_address text := btrim(coalesce(p_shipping_address, ''));
  v_line jsonb;
  v_product public.products%ROWTYPE;
  v_qty numeric;
  v_seen uuid[] := '{}';
  v_snapshot jsonb := '[]'::jsonb;
  v_total numeric := 0;
  v_order_id uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '28000';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ORDER' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_items) > 20 THEN
    RAISE EXCEPTION 'TOO_MANY_LINES' USING ERRCODE = '22023';
  END IF;

  IF char_length(v_name) NOT BETWEEN 2 AND 80 OR p_customer_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'INVALID_NAME' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_email) > 254 OR v_email !~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' THEN
    RAISE EXCEPTION 'INVALID_EMAIL' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_address) NOT BETWEEN 5 AND 200 OR p_shipping_address ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'INVALID_ADDRESS' USING ERRCODE = '22023';
  END IF;

  -- Serializa contar + insertar: sin el cerrojo, dos llamadas a la vez pasan el mismo recuento.
  PERFORM pg_advisory_xact_lock(hashtext('public.place_order'));

  IF (SELECT count(*) FROM public.orders
       WHERE user_id = v_user AND created_at > now() - interval '10 minutes') >= 3
     OR (SELECT count(*) FROM public.orders
          WHERE user_id = v_user AND created_at > now() - interval '24 hours') >= 10
     OR (SELECT count(*) FROM public.orders
          WHERE lower(customer_email) = lower(v_email) AND created_at > now() - interval '24 hours') >= 5
     OR (SELECT count(*) FROM public.orders
          WHERE created_at > now() - interval '24 hours') >= 100
  THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = 'PT429';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(v_line->'quantity') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = '22023';
    END IF;
    v_qty := (v_line->>'quantity')::numeric;
    IF v_qty <= 0 OR v_qty <> trunc(v_qty) OR v_qty > 100 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = '22023';
    END IF;

    BEGIN
      SELECT * INTO v_product FROM public.products WHERE id = (v_line->>'product_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'UNKNOWN_PRODUCT' USING ERRCODE = '22023';
    END;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'UNKNOWN_PRODUCT' USING ERRCODE = '22023';
    END IF;
    IF v_product.id = ANY (v_seen) THEN
      RAISE EXCEPTION 'DUPLICATE_PRODUCT' USING ERRCODE = '22023';
    END IF;
    v_seen := v_seen || v_product.id;

    v_total := v_total + v_product.price * v_qty;
    v_snapshot := v_snapshot || jsonb_build_object(
      'product_id', v_product.id,
      'name', v_product.name,
      'price', v_product.price,
      'quantity', v_qty
    );
  END LOOP;

  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id)
  VALUES (v_email, v_name, v_address, v_snapshot, v_total, v_user)
  RETURNING id INTO v_order_id;

  PERFORM public.enqueue_order_event(v_order_id);
  PERFORM public.kick_order_worker();

  RETURN v_order_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.place_order(jsonb, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.place_order(jsonb, text, text, text) TO authenticated;

-- ========== Reproceso acotado ==========
-- No encola si el pedido esta COMPLETED o PROCESSING, ni si su evento sigue en la cola:
-- dos eventos del mismo pedido en paralelo pueden enviar el correo dos veces.
CREATE OR REPLACE FUNCTION public.request_order_processing(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
BEGIN
  -- FOR UPDATE: una segunda pulsacion simultanea espera y ve el evento ya encolado.
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status IN ('COMPLETED', 'PROCESSING') THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pgmq.q_order_events WHERE message->>'order_id' = p_order_id::text) THEN
    RETURN;
  END IF;
  IF v_order.redrive_count >= 3 THEN
    RAISE EXCEPTION 'RETRY_LIMIT' USING ERRCODE = 'PT429';
  END IF;
  IF v_order.last_redrive_at > now() - interval '60 seconds' THEN
    RAISE EXCEPTION 'RETRY_TOO_SOON' USING ERRCODE = 'PT429';
  END IF;

  UPDATE public.orders
     SET status = 'PENDING', failure_reason = NULL,
         redrive_count = redrive_count + 1, last_redrive_at = now()
   WHERE id = p_order_id;
  PERFORM public.enqueue_order_event(p_order_id);
  PERFORM public.kick_order_worker();
END;
$$;

REVOKE EXECUTE ON FUNCTION public.request_order_processing(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_order_processing(uuid) TO authenticated;

-- ========== Facturas por borrar ==========
-- Storage no permite borrar objetos por SQL: al borrar un pedido se anota la ruta y
-- order-worker elimina el PDF con la API de Storage.
CREATE TABLE IF NOT EXISTS public.invoice_purge_queue (
  path TEXT PRIMARY KEY,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.invoice_purge_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.invoice_purge_queue FROM anon, authenticated;
GRANT SELECT, DELETE ON public.invoice_purge_queue TO service_role;

CREATE OR REPLACE FUNCTION public.queue_invoice_purge()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- La ruta es determinista: se anota aunque el worker no llegara a registrar invoice_path.
  v_path text := coalesce(OLD.invoice_path, OLD.user_id::text || '/' || OLD.id::text || '.pdf');
BEGIN
  IF v_path IS NOT NULL THEN
    INSERT INTO public.invoice_purge_queue (path) VALUES (v_path) ON CONFLICT (path) DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.queue_invoice_purge() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_queue_invoice_purge ON public.orders;
CREATE TRIGGER trigger_queue_invoice_purge
  AFTER DELETE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.queue_invoice_purge();

-- ========== Retencion ==========
CREATE OR REPLACE FUNCTION public.purge_expired_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  -- Pedidos: 30 dias. Envio y pasos caen en cascada; la factura va a invoice_purge_queue.
  DELETE FROM public.orders WHERE created_at < now() - interval '30 days';

  -- Telemetria: 7 dias. "timestamp" lo manda el cliente: lo fechado en el futuro tambien se va.
  DELETE FROM public.telemetry
   WHERE "timestamp" < now() - interval '7 days' OR "timestamp" > now() + interval '1 day';

  DELETE FROM pgmq.a_order_events WHERE archived_at < now() - interval '7 days';
  DELETE FROM pgmq.q_order_events_dlq WHERE enqueued_at < now() - interval '30 days';
  DELETE FROM pgmq.a_order_events_dlq WHERE archived_at < now() - interval '30 days';
  DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days';

  -- Usuarios anonimos de mas de 30 dias, sin pedidos y sin sesion usada en ese plazo.
  DELETE FROM auth.users u
   WHERE u.is_anonymous
     AND u.created_at < now() - interval '30 days'
     AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.user_id = u.id)
     AND NOT EXISTS (
       SELECT 1 FROM auth.sessions s
        WHERE s.user_id = u.id
          AND coalesce(s.refreshed_at AT TIME ZONE 'UTC', s.created_at) > now() - interval '30 days'
     );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.purge_expired_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_data() TO service_role;

SELECT cron.schedule('data-retention', '23 3 * * *', $cron$SELECT public.purge_expired_data()$cron$);
