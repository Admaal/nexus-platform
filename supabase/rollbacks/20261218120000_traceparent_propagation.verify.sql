-- Falla si la reversión deja rastro de la propagación de traceparent.
DO $$
BEGIN
  IF to_regprocedure('public.propose_order_cancellation(text,text)') IS NOT NULL
     OR to_regprocedure('public.cancel_order_internal(uuid,text)') IS NOT NULL
     OR to_regprocedure('public.request_refund(uuid,text,text)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'agent_proposals'
                   AND column_name = 'traceparent')
     OR pg_get_functiondef('public.confirm_agent_proposal(uuid)'::regprocedure) LIKE '%traceparent%'
     OR pg_get_functiondef('public.decide_agent_approval(uuid,boolean)'::regprocedure) LIKE '%traceparent%'
  THEN
    RAISE EXCEPTION 'La reversion de traceparent esta incompleta';
  END IF;
END
$$;
