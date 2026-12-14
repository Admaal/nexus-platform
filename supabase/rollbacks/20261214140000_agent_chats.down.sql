-- Reversión de 20261214140000_agent_chats.sql.
-- Se pierden los chats y el recuento por IP; vuelve start_agent_turn() de authenticated (20 por persona, 300 al día).
BEGIN;

SELECT cron.unschedule('agent-retention') WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'agent-retention');
DROP FUNCTION IF EXISTS public.purge_agent_data();
DROP FUNCTION IF EXISTS public.start_agent_turn(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.start_agent_chat(uuid, text);
ALTER TABLE public.agent_turns DROP COLUMN IF EXISTS chat_id, DROP COLUMN IF EXISTS ip_hash;
DROP TABLE IF EXISTS public.agent_chats;

CREATE OR REPLACE FUNCTION public.start_agent_turn()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_user_turns int;
  v_all_turns int;
  v_turn uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = '42501';
  END IF;
  -- Serializa el recuento y el alta: dos peticiones simultáneas no se cuelan por el mismo hueco.
  PERFORM pg_advisory_xact_lock(hashtext('agent_turns_quota'));

  SELECT count(*) INTO v_all_turns FROM public.agent_turns WHERE created_at >= date_trunc('day', now());
  IF v_all_turns >= 300 THEN
    RETURN jsonb_build_object('decision', 'daily-cap');
  END IF;
  SELECT count(*) INTO v_user_turns FROM public.agent_turns
   WHERE user_id = v_user AND created_at > now() - interval '24 hours';
  IF v_user_turns >= 20 THEN
    RETURN jsonb_build_object('decision', 'rate-limited');
  END IF;

  INSERT INTO public.agent_turns (user_id) VALUES (v_user) RETURNING id INTO v_turn;
  RETURN jsonb_build_object('decision', 'ok', 'turn_id', v_turn);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.start_agent_turn() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_agent_turn() TO authenticated;

COMMIT;
