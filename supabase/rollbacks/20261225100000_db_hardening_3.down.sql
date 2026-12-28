-- Reversión de 20261225100000_db_hardening_3.sql.
BEGIN;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'expire-unpaid-orders';
DROP FUNCTION IF EXISTS public.expire_unpaid_orders();

DROP INDEX IF EXISTS pgmq.idx_q_order_events_order_id;
DROP INDEX IF EXISTS public.idx_telemetry_rate_bucket;
DROP INDEX IF EXISTS public.idx_telemetry_received_at;

-- Restaurar privilegios de funciones previos a db_hardening_3 (sin reabrir tablas privadas a anon)
GRANT EXECUTE ON FUNCTION public.kick_order_worker() TO service_role;
GRANT EXECUTE ON FUNCTION public.sweep_order_worker() TO service_role;

-- Restaurar worker_heartbeat y orders.quantity (esperados por migraciones/rollbacks anteriores)
CREATE TABLE IF NOT EXISTS public.worker_heartbeat (
  job_name TEXT PRIMARY KEY,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.worker_heartbeat ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.worker_heartbeat FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "deny_worker_heartbeat_access" ON public.worker_heartbeat;
CREATE POLICY "deny_worker_heartbeat_access"
  ON public.worker_heartbeat FOR ALL
  TO PUBLIC
  USING (false)
  WITH CHECK (false);

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS quantity SMALLINT DEFAULT 1;
ALTER TABLE public.orders
  ALTER COLUMN status SET DEFAULT 'PENDING',
  ALTER COLUMN status DROP NOT NULL;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_user_id_fkey;
ALTER TABLE public.orders ADD CONSTRAINT orders_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users(id);

ALTER TABLE public.telemetry DROP CONSTRAINT IF EXISTS telemetry_lat_check;
ALTER TABLE public.telemetry DROP CONSTRAINT IF EXISTS telemetry_lon_check;
ALTER TABLE public.agent_chats DROP CONSTRAINT IF EXISTS agent_chats_turns_check;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_redrive_count_check;
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_provider_ref_nonempty;
ALTER TABLE public.stripe_events DROP CONSTRAINT IF EXISTS stripe_events_event_id_nonempty;

ALTER TABLE public.invoice_purge_queue
  DROP COLUMN IF EXISTS attempts,
  DROP COLUMN IF EXISTS next_retry_at;

-- Restaurar política de storage.objects sin initplan
DROP POLICY IF EXISTS "Leer facturas propias" ON storage.objects;
CREATE POLICY "Leer facturas propias"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'invoices'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- Restaurar check_route_deviation() sin prefijos extensions. (compatible con PostGIS en public o extensions)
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
GRANT EXECUTE ON FUNCTION public.check_route_deviation() TO PUBLIC;

-- Restaurar cancel_order_internal(uuid, text) y retirar sobrecarga de 3 argumentos
DROP FUNCTION IF EXISTS public.cancel_order_internal(uuid, text, uuid);

CREATE OR REPLACE FUNCTION public.cancel_order_internal(p_order_id uuid, p_traceparent text)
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
     WHERE order_id = p_order_id AND status IN ('proposed', 'awaiting_approval');
  ELSIF v_decision = 'cancel-and-refund' THEN
    UPDATE public.orders SET status = 'REFUNDING', failure_reason = 'USER_CANCELLED' WHERE id = p_order_id;
    UPDATE public.shipments SET status = 'CANCELLED' WHERE order_id = p_order_id;
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id AND status IN ('proposed', 'awaiting_approval');
    PERFORM public.request_refund(v_payment_id, 'USER_CANCELLED', p_traceparent);
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cancel_order_internal(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.request_order_cancellation(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id = p_order_id AND user_id = auth.uid()) THEN
    RETURN 'order-not-found';
  END IF;
  RETURN public.cancel_order_internal(p_order_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.request_order_processing(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id AND user_id = auth.uid() FOR UPDATE;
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

  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status)
  VALUES (v_email, v_name, v_address, v_snapshot, v_total, v_user, 'AWAITING_PAYMENT')
  RETURNING id INTO v_order_id;

  RETURN v_order_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.propose_order_cancellation(p_order_ref text, p_traceparent text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref text := upper(trim(coalesce(p_order_ref, '')));
  v_traceparent text;
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_refund int;
  v_decision text;
  v_proposal public.agent_proposals%ROWTYPE;
  v_matches int;
BEGIN
  IF auth.uid() IS NULL OR v_ref !~ '^[0-9A-F]{8}$' THEN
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
   WHERE user_id = auth.uid() AND upper(split_part(id::text, '-', 1)) = v_ref;
  IF v_matches <> 1 THEN
    RETURN jsonb_build_object('decision', 'order-not-found');
  END IF;
  SELECT * INTO v_order FROM public.orders
   WHERE user_id = auth.uid() AND upper(split_part(id::text, '-', 1)) = v_ref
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
    VALUES (auth.uid(), v_order.id, 'cancel_order', v_refund, now() + interval '15 minutes', v_traceparent)
    RETURNING * INTO v_proposal;
  ELSIF v_proposal.refund_minor <> v_refund THEN
    UPDATE public.agent_proposals
       SET refund_minor = v_refund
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

CREATE OR REPLACE FUNCTION public.confirm_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id uuid;
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_proposal public.agent_proposals%ROWTYPE;
  v_refund int;
  v_result text;
BEGIN
  SELECT order_id INTO v_order_id FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = auth.uid();
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  SELECT status INTO v_shipment FROM public.shipments WHERE order_id = v_order_id FOR UPDATE;

  SELECT * INTO v_proposal FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = auth.uid()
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

  IF v_order.id IS NULL OR v_order.user_id IS DISTINCT FROM auth.uid() THEN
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
    v_result := public.cancel_order_internal(v_proposal.order_id, v_proposal.traceparent);
  END IF;

  UPDATE public.agent_proposals
     SET status = 'confirmed', result = v_result, decided_at = now()
   WHERE id = v_proposal.id;
  RETURN v_result;
END;
$$;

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

  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;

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
    v_result := public.cancel_order_internal(v_proposal.order_id, v_proposal.traceparent);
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

CREATE OR REPLACE FUNCTION public.reject_agent_proposal(p_proposal_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status FROM public.agent_proposals
   WHERE id = p_proposal_id AND user_id = auth.uid()
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;
  IF v_status <> 'proposed' THEN
    RETURN 'already-decided';
  END IF;
  UPDATE public.agent_proposals SET status = 'rejected', decided_at = now() WHERE id = p_proposal_id;
  RETURN 'rejected';
END;
$$;

CREATE OR REPLACE FUNCTION public.purge_expired_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  DELETE FROM public.orders o
   WHERE o.created_at < now() - interval '30 days'
     AND o.status <> 'REFUNDING'
     AND NOT EXISTS (
       SELECT 1 FROM public.refunds r
        WHERE r.order_id = o.id AND r.status = 'pending'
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

CREATE OR REPLACE FUNCTION public.worker_dead_letter(p_msg_id bigint, p_payload jsonb, p_reason text, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
DECLARE
  v_archived boolean;
  v_order_id_text text := p_payload->>'order_id';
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
       SET status = 'FAILED', failure_reason = p_reason || ': ' || p_error
     WHERE id = v_order_id_text::uuid AND status IN ('PENDING', 'PROCESSING', 'FAILED');
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.start_agent_chat(p_user uuid, p_ip_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chat uuid;
BEGIN
  IF p_user IS NULL OR p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('agent_turns_quota'));

  IF (SELECT count(*) FROM public.agent_turns WHERE created_at >= date_trunc('day', now())) >= 300 THEN
    RETURN jsonb_build_object('decision', 'daily-cap');
  END IF;
  IF (SELECT count(*) FROM public.agent_turns WHERE ip_hash = p_ip_hash AND created_at > now() - interval '24 hours') >= 40 THEN
    RETURN jsonb_build_object('decision', 'ip-limited');
  END IF;
  IF (SELECT count(*) FROM public.agent_chats WHERE user_id = p_user AND created_at > now() - interval '24 hours') >= 5
     OR (SELECT count(*) FROM public.agent_chats WHERE ip_hash = p_ip_hash AND created_at > now() - interval '24 hours') >= 10 THEN
    RETURN jsonb_build_object('decision', 'too-many-chats');
  END IF;

  INSERT INTO public.agent_chats (user_id, ip_hash) VALUES (p_user, p_ip_hash) RETURNING id INTO v_chat;
  RETURN jsonb_build_object('decision', 'ok', 'chat_id', v_chat);
END;
$$;

CREATE OR REPLACE FUNCTION public.start_agent_turn(p_user uuid, p_chat uuid, p_ip_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chat public.agent_chats%ROWTYPE;
  v_turn uuid;
BEGIN
  IF p_user IS NULL OR p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('agent_turns_quota'));

  SELECT * INTO v_chat FROM public.agent_chats WHERE id = p_chat AND user_id = p_user FOR UPDATE;
  IF NOT FOUND OR v_chat.created_at < now() - interval '24 hours' THEN
    RETURN jsonb_build_object('decision', 'chat-not-found');
  END IF;

  IF (SELECT count(*) FROM public.agent_turns WHERE created_at >= date_trunc('day', now())) >= 300 THEN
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

CREATE OR REPLACE FUNCTION public.telemetry_rate_ok(p_truck_id text, p_limit int, p_window_seconds int)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_bucket timestamptz := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);
  v_hits int;
BEGIN
  INSERT INTO public.telemetry_rate (truck_id, bucket, hits)
  VALUES (p_truck_id, v_bucket, 1)
  ON CONFLICT (truck_id, bucket) DO UPDATE SET hits = public.telemetry_rate.hits + 1
  RETURNING hits INTO v_hits;

  RETURN v_hits <= p_limit;
END;
$$;

CREATE OR REPLACE FUNCTION public.sweep_order_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pgmq
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pgmq.q_order_events WHERE vt <= now() LIMIT 1)
     OR EXISTS (SELECT 1 FROM public.invoice_purge_queue LIMIT 1)
  THEN
    PERFORM public.kick_order_worker();
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.active_user_id();

COMMIT;
