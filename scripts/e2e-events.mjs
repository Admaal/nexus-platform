/**
 * E2E local del flujo por eventos (requiere `supabase start` y `supabase functions serve`).
 *
 *   ANON_KEY=... SERVICE_ROLE_KEY=... ORDER_WORKER_SECRET=local-worker-secret \
 *     node scripts/e2e-events.mjs
 *
 * Comprueba: place_order -> cola -> worker -> pasos -> factura firmada, idempotencia al
 * reprocesar, la ingesta de telemetría (validación, camión desconocido, rate limit), el límite
 * de pedidos bajo concurrencia y el borrado de la factura al vencer la retención.
 */
import { createClient } from "@supabase/supabase-js";

const API = process.env.LOCAL_API_URL ?? "http://127.0.0.1:54321";
const { ANON_KEY, SERVICE_ROLE_KEY, ORDER_WORKER_SECRET = "local-worker-secret" } = process.env;
if (!ANON_KEY || !SERVICE_ROLE_KEY) {
  console.error("Define ANON_KEY y SERVICE_ROLE_KEY (salida de `supabase status`).");
  process.exit(1);
}

let failures = 0;
const check = (ok, label, extra = "") => {
  console.log(`${ok ? "OK  " : "FAIL"} ${label}${extra ? ` — ${extra}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const user = createClient(API, ANON_KEY);
const admin = createClient(API, SERVICE_ROLE_KEY);

const kickWorker = () =>
  fetch(`${API}/functions/v1/order-worker`, {
    method: "POST",
    headers: { "X-API-Key": ORDER_WORKER_SECRET, "Content-Type": "application/json" },
    body: "{}",
  }).then((r) => r.json());

async function waitForStatus(orderId, status, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const { data } = await admin.from("orders").select("status, invoice_path, failure_reason").eq("id", orderId).single();
    if (data?.status === status) return data;
    await sleep(500);
  }
  return null;
}

// ---------- Pedido ----------
const { error: authError } = await user.auth.signInAnonymously();
check(!authError, "auth anónima", authError?.message);

// La API real de Storage no deja escribir a una sesión anónima, ni en su propia carpeta.
const { data: session } = await user.auth.getUser();
const { error: intruderError } = await user.storage
  .from("invoices")
  .upload(`${session.user?.id}/intruso-${Date.now()}.pdf`, new TextEncoder().encode("%PDF-1.4"), {
    contentType: "application/pdf",
  });
check(!!intruderError, "un usuario anónimo no puede subir al bucket de facturas", intruderError?.message ?? "subida aceptada");

const { data: products } = await user.from("products").select("id").limit(2);
const { data: orderId, error: orderError } = await user.rpc("place_order", {
  p_items: products.map((p) => ({ product_id: p.id, quantity: 1 })),
  // Texto que Helvetica no codifica y una dirección larga: la factura tiene que salir igual.
  p_customer_name: "Łukasz 王伟 🎉",
  p_customer_email: `e2e-${Date.now()}@test.local`, // hay un tope diario por destinatario
  p_shipping_address: "ul. Świętokrzyska 12, portal B, 4.º izquierda, junto a la plaza mayor, 45001 Toledo, España",
});
check(!orderError && !!orderId, "place_order", orderError?.message);

const unauthWorker = await fetch(`${API}/functions/v1/order-worker`, { method: "POST", body: "{}" });
check(unauthWorker.status === 401, "worker rechaza llamadas sin clave", `status ${unauthWorker.status}`);

console.log("worker:", JSON.stringify(await kickWorker()));
const completed = await waitForStatus(orderId, "COMPLETED");
check(!!completed, "pedido COMPLETED", completed ? "" : "timeout");

const { data: steps } = await admin.from("order_event_steps").select("step").eq("order_id", orderId);
check(steps?.length === 3, "3 pasos registrados", steps?.map((s) => s.step).join(","));

if (completed?.invoice_path) {
  const { data: signed } = await user.storage.from("invoices").createSignedUrl(completed.invoice_path, 60);
  const pdf = signed ? await fetch(signed.signedUrl) : null;
  check(pdf?.ok && (await pdf.arrayBuffer()).byteLength > 500, "factura descargable con URL firmada");
}

const publicUrl = `${API}/storage/v1/object/public/invoices/${completed?.invoice_path}`;
check((await fetch(publicUrl)).status >= 400, "la factura NO es pública");

// ---------- Idempotencia: reabrir el pedido y reprocesar no repite pasos ----------
await admin.from("orders").update({ status: "PENDING" }).eq("id", orderId);
await user.rpc("request_order_processing", { p_order_id: orderId });
console.log("worker (redrive):", JSON.stringify(await kickWorker()));
const again = await waitForStatus(orderId, "COMPLETED");
const { data: stepsAfter } = await admin.from("order_event_steps").select("step, completed_at").eq("order_id", orderId);
check(!!again && stepsAfter?.length === 3, "reprocesar deja el pedido COMPLETED con 3 pasos");

// ---------- Telemetría ----------
const post = (body) =>
  fetch(`${API}/functions/v1/telemetry-ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

check((await post({ truck_id: orderId, location: { lat: 39.86, lon: -4.02 } })).status === 200, "telemetría válida aceptada");
check((await post({ truck_id: orderId, location: { lat: 999, lon: -4.02 } })).status === 400, "lat fuera de rango rechazada (400)");
check((await post({ truck_id: "no-existe", location: { lat: 1, lon: 1 } })).status === 404, "camión desconocido rechazado (404)");
check((await post({ truck_id: "demo-truck-1", location: { lat: 39.86, lon: -4.02 } })).status === 200, "camión demo aceptado");

// ---------- Seguimiento en vivo: canal privado por camión, solo de recepción ----------
const listed = await createClient(API, ANON_KEY).from("telemetry").select("truck_id");
check(listed.error?.code === "42501", "anon no puede listar telemetry", listed.error?.message ?? `${listed.data?.length} filas`);

async function join(truckId) {
  const channel = createClient(API, ANON_KEY).channel(`telemetry:${truckId}`, { config: { private: true } });
  const received = [];
  channel.on("broadcast", { event: "position" }, ({ payload }) => received.push(payload));
  const status = await new Promise((resolve) => {
    channel.subscribe((s) => s !== "CLOSED" && resolve(s));
  });
  return { channel, received, status };
}

async function waitFor(condition, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && !condition()) await sleep(200);
  return condition();
}

const own = await join(orderId);
const other = await join("demo-truck-1");
check(own.status === "SUBSCRIBED" && other.status === "SUBSCRIBED", "anon entra al canal privado", `${own.status}, ${other.status}`);

// Realtime responde SUBSCRIBED antes de tener lista la replicación que reparte el Broadcast de
// la base: recién arrancado, lo publicado en ese hueco se pierde. Se reenvía, como hace el GPS.
let live = false;
for (let i = 0; i < 10 && !live; i++) {
  await post({ truck_id: orderId, location: { lat: 38.5, lon: -4.0 } });
  live = await waitFor(() => own.received.some((p) => p.lat === 38.5), 1_000);
}
check(live, "el canal del pedido recibe su posición en vivo");
check(!other.received.some((p) => p.truck_id === orderId), "otro canal no la recibe");

const intruder = await join(orderId);
const forged = { truck_id: orderId, lat: 0, lon: 0 };
await intruder.channel.send({ type: "broadcast", event: "position", payload: forged });
// Ni por la API HTTP de Broadcast, que es la otra vía de envío.
await fetch(`${API}/realtime/v1/api/broadcast`, {
  method: "POST",
  headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ messages: [{ topic: `telemetry:${orderId}`, event: "position", payload: forged, private: true }] }),
});
await post({ truck_id: orderId, location: { lat: 38.6, lon: -4.0 } });
await waitFor(() => own.received.some((p) => p.lat === 38.6));
check(
  intruder.status === "SUBSCRIBED" && !own.received.some((p) => p.lat === 0),
  "un cliente no puede publicar posiciones en el canal",
);

let limited = false;
for (let i = 0; i < 70 && !limited; i++) {
  limited = (await post({ truck_id: orderId, location: { lat: 39.86, lon: -4.02 } })).status === 429;
}
check(limited, "rate limit devuelve 429 al superar el límite");

// ---------- Límite por usuario: seis pedidos a la vez, solo entran tres ----------
const burst = createClient(API, ANON_KEY, { auth: { persistSession: false, storageKey: "e2e-burst" } });
const { error: burstAuthError } = await burst.auth.signInAnonymously();
check(!burstAuthError, "auth anónima (ráfaga)", burstAuthError?.message);

const attempts = await Promise.all(
  Array.from({ length: 6 }, (_, i) =>
    burst.rpc("place_order", {
      p_items: [{ product_id: products[0].id, quantity: 1 }],
      p_customer_name: "Ráfaga",
      p_customer_email: `burst-${Date.now()}-${i}@test.local`,
      p_shipping_address: "Toledo",
    }),
  ),
);
const accepted = attempts.filter((r) => !r.error).length;
const limitedOrders = attempts.filter((r) => r.status === 429 && r.error?.message === "RATE_LIMITED").length;
check(accepted === 3 && limitedOrders === 3, "6 pedidos simultáneos: 3 entran y 3 reciben 429", `${accepted}/${limitedOrders}`);

// ---------- Retención: la factura de un pedido vencido desaparece de Storage ----------
await admin.from("orders").update({ created_at: new Date(Date.now() - 31 * 86_400_000).toISOString() }).eq("id", orderId);
const { error: purgeError } = await admin.rpc("purge_expired_data");
check(!purgeError, "purge_expired_data", purgeError?.message);
const { data: purgedOrder } = await admin.from("orders").select("id").eq("id", orderId);
check(purgedOrder?.length === 0, "el pedido vencido ya no existe");
console.log("worker (purga):", JSON.stringify(await kickWorker()));
const { error: goneError } = await admin.storage.from("invoices").createSignedUrl(completed?.invoice_path ?? "", 60);
check(!!goneError, "la factura vencida ya no está en Storage");
const { data: pending } = await admin.from("invoice_purge_queue").select("path");
check(pending?.length === 0, "no quedan facturas por borrar", `${pending?.length}`);

console.log(failures === 0 ? "\nE2E OK" : `\nE2E con ${failures} fallo(s)`);
process.exit(failures === 0 ? 0 : 1);
