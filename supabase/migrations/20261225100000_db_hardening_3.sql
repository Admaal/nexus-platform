-- Auditoría PR 1 (db_hardening_3): retención segura de awaiting_approval, caducidad de AWAITING_PAYMENT,
-- active_user_id(), política initplan en storage.objects, índices, privilegios, locks, constraints y limpieza.
-- Reversión: supabase/rollbacks/20261225100000_db_hardening_3.down.sql

-- ========== 1. Helper active_user_id(): bloquea usuarios baneados o borrados en RPCs de escritura ==========
CREATE OR REPLACE FUNCTION public.active_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT id
    FROM auth.users
   WHERE id = auth.uid()
     AND deleted_at IS NULL
     AND (banned_until IS NULL OR banned_until <= now());
$$;
REVOKE EXECUTE ON FUNCTION public.active_user_id() FROM PUBLIC, anon, authenticated, service_role;

-- ========== 2. Esquema de orders, constraints, invoice_purge_queue y limpieza de código muerto ==========
UPDATE public.orders SET status = 'AWAITING_PAYMENT' WHERE status IS NULL;
ALTER TABLE public.orders
  ALTER COLUMN status SET DEFAULT 'AWAITING_PAYMENT',
  ALTER COLUMN status SET NOT NULL;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_user_id_fkey;
ALTER TABLE public.orders ADD CONSTRAINT orders_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE public.orders DROP COLUMN IF EXISTS quantity;
DROP TABLE IF EXISTS public.worker_heartbeat;

ALTER TABLE public.telemetry DROP CONSTRAINT IF EXISTS telemetry_lat_check;
ALTER TABLE public.telemetry ADD CONSTRAINT telemetry_lat_check CHECK (lat BETWEEN -90 AND 90);
ALTER TABLE public.telemetry DROP CONSTRAINT IF EXISTS telemetry_lon_check;
ALTER TABLE public.telemetry ADD CONSTRAINT telemetry_lon_check CHECK (lon BETWEEN -180 AND 180);

ALTER TABLE public.agent_chats DROP CONSTRAINT IF EXISTS agent_chats_turns_check;
ALTER TABLE public.agent_chats ADD CONSTRAINT agent_chats_turns_check CHECK (turns >= 0);

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_redrive_count_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_redrive_count_check CHECK (redrive_count >= 0);

ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_provider_ref_nonempty;
ALTER TABLE public.payments ADD CONSTRAINT payments_provider_ref_nonempty CHECK (btrim(provider_ref) <> '');

ALTER TABLE public.stripe_events DROP CONSTRAINT IF EXISTS stripe_events_event_id_nonempty;
ALTER TABLE public.stripe_events ADD CONSTRAINT stripe_events_event_id_nonempty CHECK (btrim(event_id) <> '');

ALTER TABLE public.invoice_purge_queue
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- ========== 3. Índices de retención y cola ==========
CREATE INDEX IF NOT EXISTS idx_telemetry_received_at
  ON public.telemetry (received_at);
CREATE INDEX IF NOT EXISTS idx_telemetry_rate_bucket
  ON public.telemetry_rate (bucket);
CREATE INDEX IF NOT EXISTS idx_q_order_events_order_id
  ON pgmq.q_order_events ((message->>'order_id'));

-- ========== 4. Política RLS initplan en storage.objects ==========
DROP POLICY IF EXISTS "Leer facturas propias" ON storage.objects;
CREATE POLICY "Leer facturas propias"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'invoices'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

-- ========== 5. check_route_deviation() sin prefijos extensions. (compatible con PostGIS en public o extensions) ==========
CREATE OR REPLACE FUNCTION public.check_route_deviation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, extensions
AS $$
DECLARE
  truck_point geography;
  route_path  geography;
  deviation_m DOUBLE PRECISION;
BEGIN
  truck_point := ST_SetSRID(ST_Point(NEW.lon, NEW.lat), 4326)::geography;

  SELECT path INTO route_path
  FROM public.routes
  WHERE id = 'toledo-peligros';

  IF route_path IS NULL THEN
    RETURN NEW;
  END IF;

  deviation_m := ST_Distance(truck_point, route_path);
  NEW.is_deviated := deviation_m > 2000;

  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.check_route_deviation() FROM PUBLIC, anon, authenticated, service_role;

-- ========== 6. place_order(): validar catálogo antes del lock, active_user_id() y tope de AWAITING_PAYMENT ==========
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
  v_user uuid := public.active_user_id();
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

  -- Validar líneas y precios del catálogo antes del cerrojo global para minimizar contención.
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

  -- Serializa contar + insertar: sin el cerrojo, dos llamadas a la vez pasan el mismo recuento.
  PERFORM pg_advisory_xact_lock(hashtext('public.place_order'));

  IF (SELECT count(*) FROM public.orders
       WHERE user_id = v_user AND created_at > now() - interval '10 minutes') >= 3
     OR (SELECT count(*) FROM public.orders
          WHERE user_id = v_user AND status = 'AWAITING_PAYMENT') >= 3
     OR (SELECT count(*) FROM public.orders
          WHERE user_id = v_user AND created_at > now() - interval '24 hours') >= 10
     OR (SELECT count(*) FROM public.orders
          WHERE lower(customer_email) = lower(v_email) AND created_at > now() - interval '24 hours') >= 5
     OR (SELECT count(*) FROM public.orders
          WHERE created_at > now() - interval '24 hours') >= 100
  THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = 'PT429';
  END IF;

  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status)
  VALUES (v_email, v_name, v_address, v_snapshot, v_total, v_user, 'AWAITING_PAYMENT')
  RETURNING id INTO v_order_id;

  RETURN v_order_id;
END;
$$;

-- ========== 7. Caducidad periódica de pedidos AWAITING_PAYMENT abandonados (>2 h) ==========
CREATE OR REPLACE FUNCTION public.expire_unpaid_orders()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ids uuid[];
  v_count integer;
BEGIN
  WITH expired AS (
    UPDATE public.orders
       SET status = 'CANCELLED', failure_reason = 'PAYMENT_EXPIRED'
     WHERE status = 'AWAITING_PAYMENT'
       AND created_at < now() - interval '2 hours'
    RETURNING id
  )
  SELECT coalesce(array_agg(id), '{}'), count(*)::integer INTO v_ids, v_count FROM expired;

  IF v_count > 0 THEN
    UPDATE public.shipments
       SET status = 'CANCELLED'
     WHERE order_id = ANY (v_ids) AND status = 'PENDING';
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = ANY (v_ids) AND status = 'proposed';
  END IF;

  RETURN v_count;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.expire_unpaid_orders() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_unpaid_orders() TO service_role;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'expire-unpaid-orders';
SELECT cron.schedule('expire-unpaid-orders', '*/15 * * * *', $cron$SELECT public.expire_unpaid_orders()$cron$);

-- ========== 8. purge_expired_data(): preservar pedidos con propuestas awaiting_approval ==========
CREATE OR REPLACE FUNCTION public.purge_expired_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  -- Pedidos: 30 dias, preservando reembolsos pendientes y propuestas awaiting_approval (ON DELETE CASCADE).
  DELETE FROM public.orders o
   WHERE o.created_at < now() - interval '30 days'
     AND o.status <> 'REFUNDING'
     AND NOT EXISTS (
       SELECT 1 FROM public.refunds r
        WHERE r.order_id = o.id AND r.status = 'pending'
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.agent_proposals ap
        WHERE ap.order_id = o.id AND ap.status = 'awaiting_approval'
     );

  DELETE FROM public.stripe_events WHERE received_at < now() - interval '30 days';

  DELETE FROM public.telemetry
   WHERE "timestamp" < now() - interval '7 days'
      OR "timestamp" > now() + interval '1 day'
      OR received_at < now() - interval '7 days';

  DELETE FROM pgmq.a_order_events WHERE archived_at < now() - interval '7 days';
  DELETE FROM pgmq.q_order_events_dlq WHERE enqueued_at < now() - interval '30 days';
  DELETE FROM pgmq.a_order_events_dlq WHERE archived_at < now() - interval '30 days';
  DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days';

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

-- ========== 9. Locks canónicos, sin doble UPDATE en agent_proposals y active_user_id() ==========
CREATE OR REPLACE FUNCTION public.cancel_order_internal(
  p_order_id uuid,
  p_traceparent text,
  p_exclude_proposal_id uuid
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_payment_id uuid;
  v_decision text;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'order-not-found';
  END IF;
  SELECT status INTO v_shipment FROM public.shipments WHERE order_id = p_order_id FOR UPDATE;

  v_decision := CASE
    WHEN v_order.status IN ('CANCELLED', 'REFUNDING', 'REFUNDED') THEN 'already-cancelled'
    WHEN v_order.status = 'AWAITING_PAYMENT' THEN 'cancel-unpaid'
    WHEN v_order.status NOT IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN 'not-cancellable'
    WHEN v_shipment = 'DELIVERED' THEN 'too-late'
    ELSE 'cancel-and-refund'
  END;

  IF v_decision = 'cancel-and-refund' THEN
    SELECT id INTO v_payment_id FROM public.payments WHERE order_id = p_order_id AND status = 'succeeded';
    IF v_payment_id IS NULL THEN
      v_decision := 'cancel-unpaid';
    END IF;
  END IF;

  IF v_decision = 'cancel-unpaid' THEN
    UPDATE public.orders SET status = 'CANCELLED', failure_reason = 'USER_CANCELLED' WHERE id = p_order_id;
    UPDATE public.shipments SET status = 'CANCELLED' WHERE order_id = p_order_id AND status <> 'DELIVERED';
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id
       AND status IN ('proposed', 'awaiting_approval')
       AND (p_exclude_proposal_id IS NULL OR id <> p_exclude_proposal_id);
  ELSIF v_decision = 'cancel-and-refund' THEN
    UPDATE public.orders SET status = 'REFUNDING', failure_reason = 'USER_CANCELLED' WHERE id = p_order_id;
    UPDATE public.shipments SET status = 'CANCELLED' WHERE order_id = p_order_id;
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id
       AND status IN ('proposed', 'awaiting_approval')
       AND (p_exclude_proposal_id IS NULL OR id <> p_exclude_proposal_id);
    PERFORM public.request_refund(v_payment_id, 'USER_CANCELLED', p_traceparent);
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cancel_order_internal(uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.cancel_order_internal(p_order_id uuid, p_traceparent text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN public.cancel_order_internal(p_order_id, p_traceparent, NULL);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cancel_order_internal(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.request_order_cancellation(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := public.active_user_id();
BEGIN
  IF v_user IS NULL OR NOT EXISTS (SELECT 1 FROM public.orders WHERE id = p_order_id AND user_id = v_user) THEN
    RETURN 'order-not-found';
  END IF;
  RETURN public.cancel_order_internal(p_order_id, NULL, NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.request_order_processing(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := public.active_user_id();
  v_order public.orders%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id AND user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status IN ('AWAITING_PAYMENT', 'CANCELLED') THEN
    RAISE EXCEPTION 'NOT_PAID' USING ERRCODE = 'PT402';
  END IF;
  IF v_order.status IN ('REFUNDING', 'REFUNDED') THEN
    RAISE EXCEPTION 'ORDER_CANCELLED' USING ERRCODE = 'PT409';
  END IF;
  IF v_order.status IN ('COMPLETED', 'PROCESSING') THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pgmq.q_order_events
     WHERE message->>'order_id' = p_order_id::text
       AND coalesce(message->>'type', 'order.created') = 'order.created'
  ) THEN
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

CREATE OR REPLACE FUNCTION public.propose_order_cancellation(p_order_ref text, p_traceparent text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := public.active_user_id();
  v_ref text := upper(trim(coalesce(p_order_ref, '')));
  v_traceparent text;
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_refund int;
  v_decision text;
  v_proposal public.agent_proposals%ROWTYPE;
  v_matches int;
BEGIN
  IF v_user IS NULL OR v_ref !~ '^[0-9A-F]{8}$' THEN
    RETURN jsonb_build_object('decision', 'order-not-found');
  END IF;

  IF p_traceparent IS NOT NULL
     AND p_traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'
     AND split_part(p_traceparent, '-', 2) <> '00000000000000000000000000000000'
     AND split_part(p_traceparent, '-', 3) <> '0000000000000000'
  THEN
    v_traceparent := p_traceparent;
  ELSE
    v_traceparent := NULL;
  END IF;

  SELECT count(*) INTO v_matches FROM public.orders
   WHERE user_id = v_user AND upper(split_part(id::text, '-', 1)) = v_ref;
  IF v_matches <> 1 THEN
    RETURN jsonb_build_object('decision', 'order-not-found');
  END IF;
  SELECT * INTO v_order FROM public.orders
   WHERE user_id = v_user AND upper(split_part(id::text, '-', 1)) = v_ref
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('decision', 'order-not-found');
  END IF;
  SELECT status INTO v_shipment FROM public.shipments WHERE order_id = v_order.id;

  IF EXISTS (SELECT 1 FROM public.agent_proposals
              WHERE order_id = v_order.id AND action = 'cancel_order' AND status = 'awaiting_approval') THEN
    RETURN jsonb_build_object('decision', 'awaiting-approval', 'order_ref', v_ref);
  END IF;

  v_decision := CASE
    WHEN v_order.status IN ('CANCELLED', 'REFUNDING', 'REFUNDED') THEN 'already-cancelled'
    WHEN v_order.status = 'AWAITING_PAYMENT' THEN 'cancel-unpaid'
    WHEN v_order.status NOT IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN 'not-cancellable'
    WHEN v_shipment = 'DELIVERED' THEN 'too-late'
    ELSE 'cancel-and-refund'
  END;

  IF v_decision NOT IN ('cancel-unpaid', 'cancel-and-refund') THEN
    RETURN jsonb_build_object('decision', v_decision, 'order_ref', v_ref);
  END IF;

  SELECT amount_minor INTO v_refund FROM public.payments WHERE order_id = v_order.id AND status = 'succeeded';
  IF v_refund IS NULL THEN
    v_decision := 'cancel-unpaid';
    v_refund := 0;
  END IF;

  UPDATE public.agent_proposals SET status = 'expired', decided_at = now()
   WHERE order_id = v_order.id AND action = 'cancel_order' AND status = 'proposed' AND expires_at <= now();

  SELECT * INTO v_proposal FROM public.agent_proposals
   WHERE order_id = v_order.id AND action = 'cancel_order' AND status = 'proposed';
  IF NOT FOUND THEN
    INSERT INTO public.agent_proposals (user_id, order_id, action, refund_minor, expires_at, traceparent)
    VALUES (v_user, v_order.id, 'cancel_order', v_refund, now() + interval '15 minutes', v_traceparent)
    RETURNING * INTO v_proposal;
  ELSIF v_proposal.refund_minor <> v_refund
     OR (v_traceparent IS NOT NULL AND v_proposal.traceparent IS DISTINCT FROM v_traceparent)
  THEN
    UPDATE public.agent_proposals
       SET refund_minor = v_refund,
           traceparent = coalesce(v_traceparent, traceparent)
     WHERE id = v_proposal.id
     RETURNING * INTO v_proposal;
  END IF;

  RETURN jsonb_build_object(
    'decision', v_decision,
    'proposal_id', v_proposal.id,
    'order_ref', v_ref,
    'refund_minor', v_proposal.refund_minor,
    'needs_approval', v_proposal.refund_minor > 20000,
    'expires_at', v_proposal.expires_at
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.propose_order_cancellation(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.propose_order_cancellation(text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.confirm_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := public.active_user_id();
  v_order_id uuid;
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_proposal public.agent_proposals%ROWTYPE;
  v_refund int;
  v_result text;
BEGIN
  IF v_user IS NULL THEN
    RETURN 'not-found';
  END IF;
  SELECT order_id INTO v_order_id FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = v_user;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;

  -- Orden canónico de locks: orders -> shipments -> agent_proposals.
  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT status INTO v_shipment FROM public.shipments WHERE order_id = v_order_id FOR UPDATE;

  SELECT * INTO v_proposal FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = v_user
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;
  IF v_proposal.status = 'confirmed' THEN
    RETURN v_proposal.result;
  END IF;
  IF v_proposal.status = 'awaiting_approval' THEN
    RETURN 'awaiting-approval';
  END IF;
  IF v_proposal.status <> 'proposed' THEN
    RETURN 'already-decided';
  END IF;
  IF v_proposal.expires_at <= now() THEN
    UPDATE public.agent_proposals SET status = 'expired', decided_at = now() WHERE id = v_proposal.id;
    RETURN 'expired';
  END IF;

  SELECT coalesce((SELECT amount_minor FROM public.payments WHERE order_id = v_proposal.order_id AND status = 'succeeded'), 0)
    INTO v_refund;
  IF v_refund <> v_proposal.refund_minor THEN
    UPDATE public.agent_proposals SET refund_minor = v_refund WHERE id = v_proposal.id;
    v_proposal.refund_minor := v_refund;
  END IF;

  IF v_order.id IS NULL OR v_order.user_id IS DISTINCT FROM v_user THEN
    v_result := 'order-not-found';
  ELSIF v_order.status IN ('CANCELLED', 'REFUNDING', 'REFUNDED') THEN
    v_result := 'already-cancelled';
  ELSIF v_order.status NOT IN ('AWAITING_PAYMENT', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN
    v_result := 'not-cancellable';
  ELSIF v_order.status <> 'AWAITING_PAYMENT' AND v_shipment = 'DELIVERED' THEN
    v_result := 'too-late';
  ELSIF v_proposal.refund_minor > 20000 THEN
    UPDATE public.agent_proposals SET status = 'awaiting_approval', awaiting_since = now() WHERE id = v_proposal.id;
    RETURN 'awaiting-approval';
  ELSE
    v_result := public.cancel_order_internal(v_proposal.order_id, v_proposal.traceparent, v_proposal.id);
  END IF;

  UPDATE public.agent_proposals
     SET status = 'confirmed', result = v_result, decided_at = now()
   WHERE id = v_proposal.id;
  RETURN v_result;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.confirm_agent_proposal(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_agent_proposal(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.decide_agent_approval(p_proposal_id uuid, p_approve boolean)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id uuid;
  v_proposal public.agent_proposals%ROWTYPE;
  v_result text;
BEGIN
  IF NOT public.is_operator() THEN
    RETURN 'forbidden';
  END IF;

  SELECT order_id INTO v_order_id FROM public.agent_proposals WHERE id = p_proposal_id;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;

  -- Orden canónico de locks: orders -> shipments -> agent_proposals.
  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  PERFORM 1 FROM public.shipments WHERE order_id = v_order_id FOR UPDATE;

  SELECT * INTO v_proposal FROM public.agent_proposals WHERE id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;
  IF v_proposal.status = 'confirmed' THEN
    RETURN v_proposal.result;
  END IF;
  IF v_proposal.status = 'declined' THEN
    RETURN 'declined';
  END IF;
  IF v_proposal.status <> 'awaiting_approval' THEN
    RETURN 'not-awaiting';
  END IF;

  IF p_approve THEN
    v_result := public.cancel_order_internal(v_proposal.order_id, v_proposal.traceparent, v_proposal.id);
    UPDATE public.agent_proposals
       SET status = 'confirmed', result = v_result, decided_at = now(), decided_by = auth.uid()
     WHERE id = v_proposal.id;
    RETURN v_result;
  END IF;

  UPDATE public.agent_proposals
     SET status = 'declined', result = 'declined', decided_at = now(), decided_by = auth.uid()
   WHERE id = v_proposal.id;
  RETURN 'declined';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.decide_agent_approval(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_agent_approval(uuid, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.reject_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := public.active_user_id();
  v_proposal public.agent_proposals%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RETURN 'not-found';
  END IF;
  SELECT * INTO v_proposal FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = v_user
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;
  IF v_proposal.status <> 'proposed' THEN
    RETURN 'already-decided';
  END IF;
  IF v_proposal.expires_at <= now() THEN
    UPDATE public.agent_proposals SET status = 'expired', decided_at = now() WHERE id = v_proposal.id;
    RETURN 'expired';
  END IF;
  UPDATE public.agent_proposals SET status = 'rejected', decided_at = now() WHERE id = v_proposal.id;
  RETURN 'rejected';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.reject_agent_proposal(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_agent_proposal(uuid) TO authenticated;

-- ========== 10. Edge cases: worker_dead_letter, start_agent_chat/turn (UTC + 20 turnos), telemetry_rate_ok, sweep ==========
CREATE OR REPLACE FUNCTION public.worker_dead_letter(p_msg_id bigint, p_payload jsonb, p_reason text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
DECLARE
  v_archived boolean;
  v_order_id_text text := p_payload->>'order_id';
  v_failure_reason text := left(
    concat_ws(': ', nullif(btrim(coalesce(p_reason, '')), ''), nullif(btrim(coalesce(p_error, '')), '')),
    500
  );
BEGIN
  SELECT pgmq.archive('order_events', p_msg_id) INTO v_archived;
  IF NOT coalesce(v_archived, false) THEN
    RETURN;
  END IF;

  PERFORM pgmq.send('order_events_dlq', coalesce(p_payload, '{}'::jsonb) || jsonb_build_object(
    'dlq_reason', p_reason,
    'error', p_error,
    'failed_at', now()
  ));

  IF coalesce(p_payload->>'type', 'order.created') = 'order.created'
     AND v_order_id_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    UPDATE public.orders
       SET status = 'FAILED', failure_reason = coalesce(nullif(v_failure_reason, ''), 'UNKNOWN_ERROR')
     WHERE id = v_order_id_text::uuid AND status IN ('PENDING', 'PROCESSING', 'FAILED');
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.worker_dead_letter(bigint, jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.worker_dead_letter(bigint, jsonb, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.start_agent_chat(p_user uuid, p_ip_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chat uuid;
  v_today_utc timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
BEGIN
  IF p_user IS NULL OR p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('agent_turns_quota'));

  IF (SELECT count(*) FROM public.agent_turns WHERE created_at >= v_today_utc) >= 300 THEN
    RETURN jsonb_build_object('decision', 'daily-cap');
  END IF;
  IF (SELECT count(*) FROM public.agent_turns WHERE ip_hash = p_ip_hash AND created_at > now() - interval '24 hours') >= 40 THEN
    RETURN jsonb_build_object('decision', 'ip-limited');
  END IF;
  IF (SELECT count(*) FROM public.agent_turns WHERE user_id = p_user AND created_at > now() - interval '24 hours') >= 20 THEN
    RETURN jsonb_build_object('decision', 'rate-limited');
  END IF;
  IF (SELECT count(*) FROM public.agent_chats WHERE user_id = p_user AND created_at > now() - interval '24 hours') >= 5
     OR (SELECT count(*) FROM public.agent_chats WHERE ip_hash = p_ip_hash AND created_at > now() - interval '24 hours') >= 10 THEN
    RETURN jsonb_build_object('decision', 'too-many-chats');
  END IF;

  INSERT INTO public.agent_chats (user_id, ip_hash) VALUES (p_user, p_ip_hash) RETURNING id INTO v_chat;
  RETURN jsonb_build_object('decision', 'ok', 'chat_id', v_chat);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.start_agent_chat(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_agent_chat(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.start_agent_turn(p_user uuid, p_chat uuid, p_ip_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chat public.agent_chats%ROWTYPE;
  v_turn uuid;
  v_today_utc timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
BEGIN
  IF p_user IS NULL OR p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('agent_turns_quota'));

  SELECT * INTO v_chat FROM public.agent_chats WHERE id = p_chat AND user_id = p_user FOR UPDATE;
  IF NOT FOUND OR v_chat.created_at < now() - interval '24 hours' THEN
    RETURN jsonb_build_object('decision', 'chat-not-found');
  END IF;

  IF (SELECT count(*) FROM public.agent_turns WHERE created_at >= v_today_utc) >= 300 THEN
    RETURN jsonb_build_object('decision', 'daily-cap');
  END IF;
  IF (SELECT count(*) FROM public.agent_turns WHERE ip_hash = p_ip_hash AND created_at > now() - interval '24 hours') >= 40 THEN
    RETURN jsonb_build_object('decision', 'ip-limited');
  END IF;
  IF (SELECT count(*) FROM public.agent_turns WHERE user_id = p_user AND created_at > now() - interval '24 hours') >= 20 THEN
    RETURN jsonb_build_object('decision', 'rate-limited');
  END IF;
  IF v_chat.turns >= 15 THEN
    RETURN jsonb_build_object('decision', 'chat-full');
  END IF;

  UPDATE public.agent_chats SET turns = turns + 1 WHERE id = v_chat.id;
  INSERT INTO public.agent_turns (user_id, chat_id, ip_hash) VALUES (p_user, v_chat.id, p_ip_hash) RETURNING id INTO v_turn;
  RETURN jsonb_build_object('decision', 'ok', 'turn_id', v_turn);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.start_agent_turn(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_agent_turn(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.telemetry_rate_ok(p_truck_id text, p_limit int, p_window_seconds int)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_bucket timestamptz;
  v_hits int;
BEGIN
  IF p_truck_id IS NULL OR btrim(p_truck_id) = ''
     OR p_limit IS NULL OR p_limit < 0
     OR p_window_seconds IS NULL OR p_window_seconds <= 0
  THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT' USING ERRCODE = '22023';
  END IF;

  v_bucket := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);

  INSERT INTO public.telemetry_rate (truck_id, bucket, hits)
  VALUES (p_truck_id, v_bucket, 1)
  ON CONFLICT (truck_id, bucket) DO UPDATE SET hits = public.telemetry_rate.hits + 1
  RETURNING hits INTO v_hits;

  RETURN v_hits <= p_limit;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.telemetry_rate_ok(text, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.telemetry_rate_ok(text, int, int) TO service_role;

CREATE OR REPLACE FUNCTION public.sweep_order_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pgmq.q_order_events WHERE vt <= now() LIMIT 1)
     OR EXISTS (SELECT 1 FROM public.invoice_purge_queue WHERE next_retry_at <= now() LIMIT 1)
  THEN
    PERFORM public.kick_order_worker();
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.sweep_order_worker() FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.kick_order_worker() FROM PUBLIC, anon, authenticated, service_role;

-- ========== 11. Privilegios residuales en tablas privadas ==========
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.shipments, public.refunds
  FROM PUBLIC, anon, authenticated;

REVOKE SELECT
  ON TABLE public.orders, public.shipments, public.order_event_steps, public.payments, public.refunds
  FROM anon;
