# NexusLogistics — Panel de telemetría

Panel de control geoespacial en tiempo real para el monorepo **Nexus Platform**.

## Arquitectura

```
Frontend (React + Leaflet)
    │ POST telemetría
    ▼
Supabase Edge Function: telemetry-ingest
    │ INSERT
    ▼
PostgreSQL + PostGIS → Broadcast (canal privado) → mapa
```

La ingesta GPS pasa por la Edge Function `telemetry-ingest` (validación, camión conocido, límite de ritmo y escritura en Supabase; sin secreto). La tabla `telemetry` no es legible desde el navegador: la base publica cada posición en el canal privado `telemetry:<truck_id>` y el panel se suscribe solo al de su `tracking_id` ([ADR 0007](../../docs/adr/0007-telemetria-publica.md)).

## Variables de entorno

Copia `.env.example` a `.env`:

| Variable | Descripción |
|----------|-------------|
| `VITE_SUPABASE_URL` | URL del proyecto Supabase |
| `VITE_SUPABASE_ANON_KEY` | Anon key |
| `VITE_TELEMETRY_INGEST_URL` | URL de `telemetry-ingest` |
| `VITE_TRUCK_ID` | UUID demo sin `?tracking_id=` |

## Desarrollo local

Desde la raíz del monorepo:

```bash
npm run dev:fleet
```

Abre [http://localhost:5174](http://localhost:5174). Con `?tracking_id=<order_id>` enlazas un pedido de la store.

## Simulación

**Iniciar Viaje** recorre coordenadas del trayecto Toledo → Peligros y envía pings cada 2 s a `telemetry-ingest`. Supabase Realtime (Broadcast) actualiza el mapa al instante.

Con `?tracking_id=` no hay botón: el viaje arranca solo cuando el envío está `IN_TRANSIT`, continúa desde la última posición guardada y se detiene cuando el servidor lo marca `DELIVERED` (posición a 500 m o menos del destino, [ADR 0010](../../docs/adr/0010-entrega-y-reapertura.md)).
