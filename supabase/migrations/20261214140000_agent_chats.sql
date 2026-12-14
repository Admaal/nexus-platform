-- Chats del asistente, freno a bots y retención (ADR 0014).
-- Un chat se abre tras verificar Cloudflare Turnstile en support-agent; los límites van aquí,
-- en RPC que solo ejecuta service_role: un bot no puede saltarse la función llamando a la RPC.
-- Límites de AGENT_LIMITS (packages/domain/src/agent.ts).

-- ========== Chats ==========
-- Solo el contador: los mensajes viven en el navegador. ip_hash = sha256(ip + pimienta), nunca la IP.
CREATE TABLE public.agent_chats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  ip_hash TEXT NOT NULL CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  turns INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_agent_chats_user_created ON public.agent_chats (user_id, created_at);
CREATE INDEX idx_agent_chats_ip_created ON public.agent_chats (ip_hash, created_at);
ALTER TABLE public.agent_chats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_chats FROM anon, authenticated;

ALTER TABLE public.agent_turns
  ADD COLUMN chat_id UUID REFERENCES public.agent_chats(id) ON DELETE SET NULL,
  ADD COLUMN ip_hash TEXT;
CREATE INDEX idx_agent_turns_ip_created ON public.agent_turns (ip_hash, created_at);

-- ========== Abrir un chat (tras Turnstile) ==========
CREATE FUNCTION public.start_agent_chat(p_user uuid, p_ip_hash text)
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

  -- Un chat que no podría responder ni se abre ni gasta cupo de chats.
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
REVOKE EXECUTE ON FUNCTION public.start_agent_chat(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_agent_chat(uuid, text) TO service_role;

-- ========== Cuota de cada turno ==========
-- Orden de agentQuota: tope global, IP, persona y chat. Sustituye a start_agent_turn() de authenticated.
DROP FUNCTION public.start_agent_turn();

CREATE FUNCTION public.start_agent_turn(p_user uuid, p_chat uuid, p_ip_hash text)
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
REVOKE EXECUTE ON FUNCTION public.start_agent_turn(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_agent_turn(uuid, uuid, text) TO service_role;

-- ========== Retención: 30 días ==========
CREATE FUNCTION public.purge_agent_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.agent_turns WHERE created_at < now() - interval '30 days';
  DELETE FROM public.agent_proposals WHERE created_at < now() - interval '30 days';
  DELETE FROM public.agent_chats WHERE created_at < now() - interval '30 days';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.purge_agent_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_agent_data() TO service_role;

SELECT cron.schedule('agent-retention', '13 3 * * *', $cron$SELECT public.purge_agent_data()$cron$);
