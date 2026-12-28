-- Falla si la reversión deja rastro de 20261130230000_delivery_and_last_position.sql.
DO $$
BEGIN
  IF to_regprocedure('public.get_last_position(uuid)') IS NOT NULL
     OR to_regprocedure('public.keep_shipment_delivered()') IS NOT NULL
     OR to_regprocedure('public.mark_shipment_delivered()') IS NOT NULL
     OR to_regclass('public.idx_telemetry_truck_received') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'telemetry' AND column_name = 'received_at'
     )
  THEN
    RAISE EXCEPTION 'La reversion de delivery_and_last_position esta incompleta';
  END IF;
END
$$;
