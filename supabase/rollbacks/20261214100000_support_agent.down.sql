-- Reversión de 20261214100000_support_agent.sql.
-- Se pierden las propuestas abiertas y la auditoría de turnos: las acciones ya confirmadas siguen en orders y refunds.
BEGIN;

DROP FUNCTION IF EXISTS public.reject_agent_proposal(uuid);
DROP FUNCTION IF EXISTS public.confirm_agent_proposal(uuid);
DROP FUNCTION IF EXISTS public.propose_order_cancellation(text);
DROP FUNCTION IF EXISTS public.start_agent_turn();
DROP TABLE IF EXISTS public.agent_turns;
DROP TABLE IF EXISTS public.agent_proposals;

COMMIT;
