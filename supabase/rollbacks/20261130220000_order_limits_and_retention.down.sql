-- Reversion de 20261130220000_order_limits_and_retention.sql: vuelve al estado de F2.
-- Los datos ya purgados NO se recuperan. Las facturas anotadas y aun sin borrar se quedan en Storage.
BEGIN;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'data-retention';
DROP FUNCTION IF EXISTS public.purge_expired_data();

DROP TRIGGER IF EXISTS trigger_queue_invoice_purge ON public.orders;
DROP FUNCTION IF EXISTS public.queue_invoice_purge();
DROP TABLE IF EXISTS public.invoice_purge_queue;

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
  v_line jsonb;
  v_product public.products%ROWTYPE;
  v_qty numeric;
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

    v_total := v_total + v_product.price * v_qty;
    v_snapshot := v_snapshot || jsonb_build_object(
      'product_id', v_product.id,
      'name', v_product.name,
      'price', v_product.price,
      'quantity', v_qty
    );
  END LOOP;

  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id)
  VALUES (p_customer_email, p_customer_name, p_shipping_address, v_snapshot, v_total, v_user)
  RETURNING id INTO v_order_id;

  PERFORM public.enqueue_order_event(v_order_id);
  PERFORM public.kick_order_worker();

  RETURN v_order_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.request_order_processing(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status FROM public.orders WHERE id = p_order_id AND user_id = auth.uid();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_status = 'COMPLETED' THEN
    RETURN;
  END IF;

  UPDATE public.orders SET status = 'PENDING', failure_reason = NULL WHERE id = p_order_id;
  PERFORM public.enqueue_order_event(p_order_id);
  PERFORM public.kick_order_worker();
END;
$$;

DROP INDEX IF EXISTS public.idx_orders_user_created;
DROP INDEX IF EXISTS public.idx_orders_email_created;
DROP INDEX IF EXISTS public.idx_orders_created;
ALTER TABLE public.orders DROP COLUMN IF EXISTS redrive_count, DROP COLUMN IF EXISTS last_redrive_at;

COMMIT;
