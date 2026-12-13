-- Falla si la reversión deja algo de la migración de reembolsos.
DO $$
BEGIN
  IF to_regclass('public.refunds') IS NOT NULL
     OR to_regprocedure('public.request_order_cancellation(uuid)') IS NOT NULL
     OR to_regprocedure('public.complete_refund(uuid,text)') IS NOT NULL
     OR to_regprocedure('public.request_refund(uuid,text)') IS NOT NULL
     OR to_regprocedure('public.keep_shipment_cancelled()') IS NOT NULL
     OR pg_get_functiondef('public.confirm_order_payment(text,uuid,text,text,integer,text)'::regprocedure) LIKE '%already-paid%'
     OR pg_get_functiondef('public.request_order_processing(uuid)'::regprocedure) LIKE '%ORDER_CANCELLED%'
     OR pg_get_functiondef('public.worker_dead_letter(bigint,jsonb,text,text)'::regprocedure) LIKE '%order.created%'
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trigger_keep_shipment_cancelled')
  THEN
    RAISE EXCEPTION 'La reversion esta incompleta';
  END IF;
END
$$;
