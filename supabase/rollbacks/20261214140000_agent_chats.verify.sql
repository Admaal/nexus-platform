-- Falla si la reversión deja algo de los chats del agente o no devuelve la cuota anterior.
DO $$
BEGIN
  IF to_regclass('public.agent_chats') IS NOT NULL
     OR to_regprocedure('public.start_agent_chat(uuid,text)') IS NOT NULL
     OR to_regprocedure('public.start_agent_turn(uuid,uuid,text)') IS NOT NULL
     OR to_regprocedure('public.purge_agent_data()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'agent-retention')
     OR EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'agent_turns' AND column_name IN ('chat_id', 'ip_hash'))
     OR to_regprocedure('public.start_agent_turn()') IS NULL
  THEN
    RAISE EXCEPTION 'La reversion esta incompleta';
  END IF;
END
$$;
