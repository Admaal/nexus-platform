-- Falla si la reversion deja algo de la migracion de cobros.
DO $$
BEGIN
  IF to_regclass('public.payments') IS NOT NULL
     OR to_regclass('public.stripe_events') IS NOT NULL
     OR to_regprocedure('public.confirm_order_payment(text,uuid,text,text,integer,text)') IS NOT NULL
     OR to_regprocedure('public.expire_order_payment(text,uuid)') IS NOT NULL
     OR pg_get_functiondef('public.place_order(jsonb,text,text,text)'::regprocedure) LIKE '%AWAITING_PAYMENT%'
     OR pg_get_functiondef('public.request_order_processing(uuid)'::regprocedure) LIKE '%NOT_PAID%'
  THEN
    RAISE EXCEPTION 'La reversion esta incompleta';
  END IF;
END
$$;
