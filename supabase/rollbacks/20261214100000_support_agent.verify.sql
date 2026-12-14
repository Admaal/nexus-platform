-- Falla si la reversión deja algo de la migración del agente.
DO $$
BEGIN
  IF to_regclass('public.agent_proposals') IS NOT NULL
     OR to_regclass('public.agent_turns') IS NOT NULL
     OR to_regprocedure('public.start_agent_turn()') IS NOT NULL
     OR to_regprocedure('public.propose_order_cancellation(text)') IS NOT NULL
     OR to_regprocedure('public.confirm_agent_proposal(uuid)') IS NOT NULL
     OR to_regprocedure('public.reject_agent_proposal(uuid)') IS NOT NULL
  THEN
    RAISE EXCEPTION 'La reversion esta incompleta';
  END IF;
END
$$;
