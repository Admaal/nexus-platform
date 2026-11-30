# 0007. El tracking_id es la capacidad: telemetría por canal privado e ingesta sin secreto

Estado: aceptada (revisada: la lectura dejó de ser pública)

## Contexto

El simulador de GPS corre en el navegador, así que cualquier secreto para llamar a la ingesta acabaría en el bundle. El secreto anterior no protegía nada.

El panel usa el id del pedido como `truck_id`. Con `telemetry` legible por todos (`USING (true)`, para que Realtime funcionara con un filtro), cualquiera podía listar ids de pedidos, ver sus recorridos y, con esos ids, inyectar posiciones. Eso anulaba el `tracking_id` como token de capacidad de `get_shipment`.

## Decisión

**Lectura.** `anon` y `authenticated` no tienen ningún privilegio sobre `telemetry` y la tabla sale de la publicación `supabase_realtime`. Un trigger publica cada posición con `realtime.send` en el canal privado `telemetry:<truck_id>`. La única política de `realtime.messages` permite **recibir** por el canal de telemetría al que se está unido; no hay política de `INSERT`, así que un cliente no puede emitir. Conocer el UUID del pedido es la capacidad.

**Escritura.** `telemetry-ingest` no usa secreto. Valida el cuerpo con Zod (rangos de latitud y longitud), solo acepta camiones conocidos (un pedido existente o el `DEMO_TRUCK_ID` configurado) y limita a 60 pings por minuto y camión con una ventana fija en base de datos (`telemetry_rate_ok`). Escribe quien conoce el `tracking_id`.

## Consecuencias

- Sin el `tracking_id` no se puede ver ni escribir la telemetría de un pedido: ya no hay forma de listar ids.
- Quien conoce un id puede escribir telemetría de ese pedido, dentro del límite. Es aceptable en una demo; un sistema real autenticaría al dispositivo.
- El canal del camión de demo (`DEMO_TRUCK_ID`) es público de hecho, porque su id está en el bundle.
- No hay historial al abrir el enlace: solo la última posición recibida ([0010](0010-entrega-y-reapertura.md)).
- `realtime.send` no hace fallar la inserción si no puede publicar: se perdería la posición en vivo, no el registro.
- Los ids que se hubieran copiado antes del cambio siguen valiendo para ver el estado del envío y escribir telemetría de ese pedido.

## Alternativas descartadas

- **Sondear una RPC `get_telemetry(tracking_id)`:** más simple, pero añade carga constante y sustituye el envío por eventos con un refresco periódico.
- **Canal público de Broadcast:** la capacidad sería la misma, pero cualquier suscriptor podría emitir posiciones falsas sin pasar por la ingesta.
- **Segundo token solo para escribir:** el simulador corre en el navegador del cliente, así que lo recibiría el mismo que ya tiene el enlace.
- **Exigir sesión del propietario:** no cubre el seguimiento abierto desde el email en otro navegador.
- **Mover el simulador al servidor:** requiere un proceso de larga duración que Edge Functions no ofrece.
