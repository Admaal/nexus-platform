-- Auditoría v2 PR 1 (db_hardening_4):
--   DB-A1: desacoplar el cupo global de place_order (100/24 h de pedidos pagados/procesados + 200 AWAITING_PAYMENT activos).
--   DB-M1: active_user_id() en las 6 políticas RLS SELECT de public y en storage.objects.
--   DB-M2: purge_expired_data() preserva stripe_events de pedidos vivos; confirm_order_payment() devuelve 'duplicate' en REFUNDING/REFUNDED.
--   DB-M3: decide_agent_approval() rechaza p_approve IS NULL con 22023.
--   DB-M5 + EF-A1 SQL: índices parciales en orders, índice + GRANT UPDATE en invoice_purge_queue,
--                      FOR UPDATE SKIP LOCKED en expire_unpaid_orders() y búsqueda UUID sargable en propose_order_cancellation().
--   DB-M6: trigger BEFORE UPDATE OF user_id en orders para fijar invoice_path determinista antes de desvincular usuario borrado.
--   DB-B1..B4: revocar enqueue_order_event a service_role, CHECK de escala/ip_hash/refunds, BIGINT en *_minor y borrar sobrecargas muertas.
-- Reversión: supabase/rollbacks/20261228100000_db_hardening_4.down.sql

-- ========== 1. DB-M1: active_user_id() ejecutable por authenticated y aplicado en las 7 políticas RLS SELECT ==========
GRANT EXECUTE ON FUNCTION public.active_user_id() TO authenticated;

DROP POLICY IF EXISTS "Permitir leer propios pedidos" ON public.orders;
CREATE POLICY "Permitir leer propios pedidos"
  ON public.orders FOR SELECT
  TO authenticated
  USING ((SELECT public.active_user_id()) = user_id);

DROP POLICY IF EXISTS "Leer envios de los propios pedidos" ON public.shipments;
CREATE POLICY "Leer envios de los propios pedidos"
  ON public.shipments FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = shipments.order_id AND o.user_id = (SELECT public.active_user_id())
    )
  );

DROP POLICY IF EXISTS "Leer pasos de los propios pedidos" ON public.order_event_steps;
CREATE POLICY "Leer pasos de los propios pedidos"
  ON public.order_event_steps FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = order_event_steps.order_id AND o.user_id = (SELECT public.active_user_id())
    )
  );

DROP POLICY IF EXISTS "payments_select_own" ON public.payments;
CREATE POLICY "payments_select_own"
  ON public.payments FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = payments.order_id AND o.user_id = (SELECT public.active_user_id())
    )
  );

DROP POLICY IF EXISTS "refunds_select_own" ON public.refunds;
CREATE POLICY "refunds_select_own"
  ON public.refunds FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = refunds.order_id AND o.user_id = (SELECT public.active_user_id())
    )
  );

DROP POLICY IF EXISTS "agent_proposals_select_own" ON public.agent_proposals;
CREATE POLICY "agent_proposals_select_own"
  ON public.agent_proposals FOR SELECT
  TO authenticated
  USING (user_id = (SELECT public.active_user_id()));

DROP POLICY IF EXISTS "Leer facturas propias" ON storage.objects;
CREATE POLICY "Leer facturas propias"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'invoices'
    AND (storage.foldername(name))[1] = (SELECT public.active_user_id())::text
  );

-- ========== 2. DB-M5 + EF-A1 SQL: índices parciales y soporte de reintentos en invoice_purge_queue ==========
CREATE INDEX IF NOT EXISTS idx_orders_awaiting_created
  ON public.orders (created_at) WHERE status = 'AWAITING_PAYMENT';
CREATE INDEX IF NOT EXISTS idx_orders_awaiting_user
  ON public.orders (user_id) WHERE status = 'AWAITING_PAYMENT';
CREATE INDEX IF NOT EXISTS idx_invoice_purge_next_retry
  ON public.invoice_purge_queue (next_retry_at);

GRANT UPDATE ON TABLE public.invoice_purge_queue TO service_role;

-- ========== 3. DB-M6: fijar invoice_path determinista cuando se desvincula user_id (ON DELETE SET NULL) ==========
CREATE OR REPLACE FUNCTION public.preserve_invoice_path_on_user_unlink()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.user_id IS NOT NULL AND NEW.user_id IS NULL AND NEW.invoice_path IS NULL THEN
    NEW.invoice_path := OLD.user_id::text || '/' || OLD.id::text || '.pdf';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.preserve_invoice_path_on_user_unlink() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trigger_preserve_invoice_path_on_user_unlink ON public.orders;
CREATE TRIGGER trigger_preserve_invoice_path_on_user_unlink
  BEFORE UPDATE OF user_id ON public.orders
  FOR EACH ROW
  WHEN (OLD.user_id IS NOT NULL AND NEW.user_id IS NULL AND NEW.invoice_path IS NULL)
  EXECUTE FUNCTION public.preserve_invoice_path_on_user_unlink();

-- ========== 4. DB-B1, DB-B2 y DB-B4: privilegios, constraints, BIGINT en *_minor y limpieza de sobrecargas ==========
REVOKE EXECUTE ON FUNCTION public.enqueue_order_event(uuid) FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION IF EXISTS public.cancel_order_internal(uuid);
DROP FUNCTION IF EXISTS public.cancel_order_internal(uuid, text);

ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_price_scale_check;
ALTER TABLE public.products ADD CONSTRAINT products_price_scale_check
  CHECK (price = round(price, 2));

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_total_scale_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_total_scale_check
  CHECK (total = round(total, 2));

ALTER TABLE public.agent_turns DROP CONSTRAINT IF EXISTS agent_turns_ip_hash_check;
ALTER TABLE public.agent_turns ADD CONSTRAINT agent_turns_ip_hash_check
  CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE public.refunds DROP CONSTRAINT IF EXISTS refunds_succeeded_fields_check;
ALTER TABLE public.refunds ADD CONSTRAINT refunds_succeeded_fields_check
  CHECK (
    status <> 'succeeded'
    OR (
      provider_refund_id IS NOT NULL
      AND btrim(provider_refund_id) <> ''
      AND completed_at IS NOT NULL
    )
  );

ALTER TABLE public.payments ALTER COLUMN amount_minor TYPE BIGINT;
ALTER TABLE public.refunds ALTER COLUMN amount_minor TYPE BIGINT;
ALTER TABLE public.agent_proposals ALTER COLUMN refund_minor TYPE BIGINT;

DROP FUNCTION IF EXISTS public.list_pending_approvals();
CREATE FUNCTION public.list_pending_approvals()
RETURNS TABLE (
  proposal_id uuid,
  order_ref text,
  refund_minor bigint,
  order_status text,
  shipment_status text,
  awaiting_since timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_operator() THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT p.id, upper(split_part(p.order_id::text, '-', 1)), p.refund_minor, o.status, s.status, p.awaiting_since
      FROM public.agent_proposals p
      JOIN public.orders o ON o.id = p.order_id
      LEFT JOIN public.shipments s ON s.order_id = p.order_id
     WHERE p.status = 'awaiting_approval'
     ORDER BY p.awaiting_since;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.list_pending_approvals() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_pending_approvals() TO authenticated;

-- ========== 5. DB-A1: place_order() desacopla cupo global 100/24 h de AWAITING_PAYMENT/CANCELLED sin pago ==========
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
     -- Cupo global anti-costes (100/24 h): excluye AWAITING_PAYMENT y CANCELLED sin cobro.
     OR (SELECT count(*) FROM public.orders o
          WHERE o.created_at > now() - interval '24 hours'
            AND o.status <> 'AWAITING_PAYMENT'
            AND (
              o.status <> 'CANCELLED'
              OR EXISTS (SELECT 1 FROM public.payments p WHERE p.order_id = o.id)
            )) >= 100
     -- Cupo independiente de AWAITING_PAYMENT activos simultáneos (liberado por expire_unpaid_orders).
     OR (SELECT count(*) FROM public.orders
          WHERE status = 'AWAITING_PAYMENT') >= 200
  THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = 'PT429';
  END IF;

  INSERT INTO public.orders (customer_email, customer_name, shipping_address, items, total, user_id, status)
  VALUES (v_email, v_name, v_address, v_snapshot, v_total, v_user, 'AWAITING_PAYMENT')
  RETURNING id INTO v_order_id;

  RETURN v_order_id;
END;
$$;

-- ========== 6. DB-M2 + DB-B2: confirm_order_payment(bigint) y duplicate en REFUNDING/REFUNDED ==========
DROP FUNCTION IF EXISTS public.confirm_order_payment(text, uuid, text, text, integer, text);
CREATE FUNCTION public.confirm_order_payment(
  p_event_id text,
  p_order_id uuid,
  p_provider text,
  p_provider_ref text,
  p_amount_minor bigint,
  p_currency text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_decision text;
  v_payment_id uuid;
BEGIN
  IF p_amount_minor IS NULL OR p_amount_minor <= 0 THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_AMOUNT' USING ERRCODE = '22023';
  END IF;
  IF p_currency IS NULL OR btrim(p_currency) = '' THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_CURRENCY' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;

  INSERT INTO public.stripe_events (event_id, type, order_id)
  VALUES (p_event_id, 'checkout.session.completed', CASE WHEN v_order.id IS NULL THEN NULL ELSE p_order_id END)
  ON CONFLICT (event_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'duplicate';
  END IF;

  IF v_order.id IS NULL THEN
    RETURN 'order-not-found';
  END IF;

  v_decision := CASE
    WHEN v_order.status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') THEN
      CASE WHEN EXISTS (SELECT 1 FROM public.payments
                         WHERE order_id = p_order_id AND provider = p_provider AND provider_ref = p_provider_ref)
           THEN 'duplicate' ELSE 'already-paid' END
    WHEN v_order.status IN ('REFUNDING', 'REFUNDED') THEN
      CASE WHEN EXISTS (SELECT 1 FROM public.payments
                         WHERE order_id = p_order_id AND provider = p_provider AND provider_ref = p_provider_ref)
           THEN 'duplicate' ELSE 'not-payable' END
    WHEN v_order.status <> 'AWAITING_PAYMENT' THEN 'not-payable'
    WHEN lower(p_currency) IS DISTINCT FROM 'eur' THEN 'currency-mismatch'
    WHEN p_amount_minor IS DISTINCT FROM round(v_order.total * 100)::bigint THEN 'amount-mismatch'
    ELSE 'mark-paid'
  END;

  IF v_decision = 'duplicate' THEN
    RETURN v_decision;
  END IF;

  INSERT INTO public.payments (order_id, provider, provider_ref, amount_minor, currency, status)
  VALUES (p_order_id, p_provider, p_provider_ref, p_amount_minor, lower(p_currency),
          CASE WHEN v_decision = 'mark-paid' THEN 'succeeded' ELSE 'unmatched' END)
  ON CONFLICT (provider, provider_ref) DO NOTHING
  RETURNING id INTO v_payment_id;

  IF v_decision = 'mark-paid' THEN
    IF v_payment_id IS NULL THEN
      RETURN 'duplicate';
    END IF;
    UPDATE public.orders SET status = 'PENDING', failure_reason = NULL WHERE id = p_order_id;
    UPDATE public.agent_proposals
       SET status = 'expired', decided_at = now()
     WHERE order_id = p_order_id AND status = 'proposed';
    PERFORM public.enqueue_order_event(p_order_id);
    PERFORM public.kick_order_worker();
  ELSIF v_payment_id IS NOT NULL THEN
    PERFORM public.request_refund(v_payment_id, 'ORPHAN_PAYMENT');
  END IF;

  RETURN v_decision;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_order_payment(text, uuid, text, text, bigint, text) TO service_role;

-- ========== 7. DB-M2: purge_expired_data() conserva stripe_events cuyos pedidos siguen vivos ==========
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
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.agent_proposals ap
        WHERE ap.order_id = o.id AND ap.status = 'awaiting_approval'
     );

  DELETE FROM public.stripe_events se
   WHERE se.received_at < now() - interval '30 days'
     AND (
       se.order_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.id = se.order_id)
     );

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

-- ========== 8. DB-M5: expire_unpaid_orders() con ORDER BY id FOR UPDATE SKIP LOCKED ==========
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
  WITH to_expire AS (
    SELECT id
      FROM public.orders
     WHERE status = 'AWAITING_PAYMENT'
       AND created_at < now() - interval '2 hours'
     ORDER BY id
     FOR UPDATE SKIP LOCKED
  ),
  expired AS (
    UPDATE public.orders o
       SET status = 'CANCELLED', failure_reason = 'PAYMENT_EXPIRED'
      FROM to_expire t
     WHERE o.id = t.id
    RETURNING o.id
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

-- ========== 9. DB-M5 + DB-B2: propose_order_cancellation() sargable por rango UUID y refund_minor bigint ==========
CREATE OR REPLACE FUNCTION public.propose_order_cancellation(p_order_ref text, p_traceparent text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := public.active_user_id();
  v_ref text := upper(trim(coalesce(p_order_ref, '')));
  v_min_id uuid;
  v_max_id uuid;
  v_ids uuid[];
  v_traceparent text;
  v_order public.orders%ROWTYPE;
  v_shipment text;
  v_refund bigint;
  v_decision text;
  v_proposal public.agent_proposals%ROWTYPE;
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

  v_min_id := (lower(v_ref) || '-0000-0000-0000-000000000000')::uuid;
  v_max_id := (lower(v_ref) || '-ffff-ffff-ffff-ffffffffffff')::uuid;

  SELECT array_agg(id) INTO v_ids
    FROM (
      SELECT id
        FROM public.orders
       WHERE id BETWEEN v_min_id AND v_max_id
         AND user_id = v_user
       ORDER BY id
       LIMIT 2
    ) matched;
  IF coalesce(array_length(v_ids, 1), 0) <> 1 THEN
    RETURN jsonb_build_object('decision', 'order-not-found');
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_ids[1] AND user_id = v_user FOR UPDATE;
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
  v_refund bigint;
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

-- ========== 10. DB-M3: decide_agent_approval() rechaza p_approve IS NULL con 22023 ==========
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
  IF p_approve IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT' USING ERRCODE = '22023';
  END IF;

  SELECT order_id INTO v_order_id FROM public.agent_proposals WHERE id = p_proposal_id;
  IF NOT FOUND THEN
    RETURN 'not-found';
  END IF;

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
