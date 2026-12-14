-- Falla si la reversión deja algo de la aprobación por operador.
DO $$
BEGIN
  IF to_regprocedure('public.decide_agent_approval(uuid,boolean)') IS NOT NULL
     OR to_regprocedure('public.list_pending_approvals()') IS NOT NULL
     OR to_regprocedure('public.cancel_order_internal(uuid)') IS NOT NULL
     OR to_regprocedure('public.is_operator()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'agent_proposals'
                   AND column_name IN ('awaiting_since', 'decided_by'))
     OR pg_get_functiondef('public.confirm_agent_proposal(uuid)'::regprocedure) LIKE '%awaiting%'
  THEN
    RAISE EXCEPTION 'La reversion esta incompleta';
  END IF;
END
$$;
