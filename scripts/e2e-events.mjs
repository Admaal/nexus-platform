/**
 * E2E local del flujo por eventos (requiere `supabase start` y `supabase functions serve`).
 *
 *   ANON_KEY=... SERVICE_ROLE_KEY=... ORDER_WORKER_SECRET=local-worker-secret \
 *     node scripts/e2e-events.mjs
 *
 * Comprueba: place_order -> cobro (proveedor fake y webhook firmado) -> cola -> worker -> pasos ->
 * factura firmada, idempotencia del webhook y al
 * reprocesar, la ingesta de telemetría (validación, camión desconocido, rate limit), el límite
 * de pedidos bajo concurrencia y el borrado de la factura al vencer la retención.
 */
import { createHmac } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const API = process.env.SUPABASE_URL ?? process.env.LOCAL_API_URL ?? "http://127.0.0.1:54321";
const {
  ANON_KEY,
  SERVICE_ROLE_KEY,
  ORDER_WORKER_SECRET = "local-worker-secret",
  STRIPE_WEBHOOK_SECRET = "whsec_local_test",
} = process.env;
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

const kickWorker = async () => {
  const res = await fetch(`${API}/functions/v1/order-worker`, {
    method: "POST",
    headers: { "X-API-Key": ORDER_WORKER_SECRET, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!res.ok) {
    throw new Error(`order-worker devolvió HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
};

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

// ---------- Cobro ----------
const queuedFor = async (id) => {
  const { data } = await admin.from("orders").select("status").eq("id", id).single();
  return data?.status;
};
check((await queuedFor(orderId)) === "AWAITING_PAYMENT", "el pedido nuevo espera el pago");

const checkout = (client, id) => client.functions.invoke("create-checkout", { body: { order_id: id } });

// Otro usuario no puede iniciar el cobro de un pedido ajeno: la RLS no se lo deja ver.
const stranger = createClient(API, ANON_KEY, { auth: { persistSession: false, storageKey: "e2e-stranger" } });
await stranger.auth.signInAnonymously();
const foreign = await checkout(stranger, orderId);
const foreignBody = await foreign.error?.context?.json?.().catch(() => null);
check(
  foreign.error?.context?.status === 404 && foreignBody?.error === "ORDER_NOT_FOUND",
  "create-checkout rechaza un pedido ajeno (404)",
  `${foreign.error?.context?.status} ${JSON.stringify(foreignBody)}`,
);

// Con PAYMENTS_FAKE=true el proveedor es fake: confirma el cobro por la misma RPC que el webhook.
// El importe que mande el cliente se ignora: el cobro registrado es el total de la BD.
const paid = await user.functions.invoke("create-checkout", { body: { order_id: orderId, amount: 1, amount_minor: 1 } });
check(paid.data?.mode === "fake" && paid.data?.result === "mark-paid", "create-checkout (fake) confirma el cobro", JSON.stringify(paid.data ?? paid.error?.message));
check((await queuedFor(orderId)) === "PENDING", "el pedido pagado pasa a PENDING");
const { data: orderRow } = await admin.from("orders").select("total").eq("id", orderId).single();
const { data: fakePayment } = await admin.from("payments").select("amount_minor").eq("order_id", orderId).single();
check(
  fakePayment?.amount_minor === Math.round(Number(orderRow?.total) * 100),
  "el cobro usa el total de la BD, no el importe del cliente",
  `${fakePayment?.amount_minor}`,
);
const again1 = await checkout(user, orderId);
check(again1.error?.context?.status === 409, "un segundo checkout del mismo pedido se rechaza (409)", `${again1.error?.context?.status}`);

// ---------- Webhook de Stripe ----------
const webhook = (payload, signature) =>
  fetch(`${API}/functions/v1/stripe-webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(signature ? { "Stripe-Signature": signature } : {}) },
    body: payload,
  });
const sign = (payload) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac("sha256", STRIPE_WEBHOOK_SECRET).update(`${t}.${payload}`).digest("hex")}`;
};
const { data: hookOrderId } = await user.rpc("place_order", {
  p_items: [{ product_id: products[0].id, quantity: 2 }],
  p_customer_name: "Webhook",
  p_customer_email: `hook-${Date.now()}@test.local`,
  p_shipping_address: "Calle Webhook 1",
});
const { data: hookOrder } = await admin.from("orders").select("total").eq("id", hookOrderId).single();
const completedEvent = JSON.stringify({
  id: `evt_e2e_${Date.now()}`,
  object: "event",
  livemode: false,
  type: "checkout.session.completed",
  data: {
    object: {
      id: `cs_e2e_${Date.now()}`,
      object: "checkout.session",
      client_reference_id: hookOrderId,
      payment_status: "paid",
      amount_total: Math.round(Number(hookOrder.total) * 100),
      currency: "eur",
    },
  },
});

check((await webhook(completedEvent)).status === 400, "webhook sin firma rechazado (400)");
check((await webhook(completedEvent, "t=1,v1=deadbeef")).status === 400, "webhook con firma falsa rechazado (400)");
check((await queuedFor(hookOrderId)) === "AWAITING_PAYMENT", "una firma inválida no toca el pedido");

const first = await webhook(completedEvent, sign(completedEvent));
const firstBody = await first.json();
check(first.status === 200 && firstBody.result === "mark-paid", "webhook firmado marca el pedido como pagado", JSON.stringify(firstBody));
const resent = await webhook(completedEvent, sign(completedEvent));
check(resent.status === 200 && (await resent.json()).result === "duplicate", "el mismo evento reenviado es un duplicado");
const { data: hookPayments } = await admin.from("payments").select("status").eq("order_id", hookOrderId);
check(hookPayments?.length === 1 && hookPayments[0].status === "succeeded", "un solo pago registrado", JSON.stringify(hookPayments));

// Crea un pedido con un usuario anónimo nuevo (cada usuario admite 3 pedidos cada 10 min).
const newOrder = async (label) => {
  const buyer = createClient(API, ANON_KEY, { auth: { persistSession: false, storageKey: `e2e-${label}` } });
  await buyer.auth.signInAnonymously();
  const { data } = await buyer.rpc("place_order", {
    p_items: [{ product_id: products[0].id, quantity: 1 }],
    p_customer_name: label,
    p_customer_email: `${label.toLowerCase()}-${Date.now()}@test.local`,
    p_shipping_address: `Calle ${label} 1`,
  });
  const { data: row } = await admin.from("orders").select("total").eq("id", data).single();
  return { id: data, amount: Math.round(Number(row.total) * 100), buyer };
};
const sessionEvent = (type, id, amount, suffix, session = `cs_e2e_${suffix}_${Date.now()}`) =>
  JSON.stringify({
    id: `evt_e2e_${suffix}_${Date.now()}`,
    object: "event",
    livemode: false,
    type,
    data: {
      object: {
        id: session,
        object: "checkout.session",
        client_reference_id: id,
        payment_status: type === "checkout.session.completed" ? "paid" : "unpaid",
        amount_total: amount,
        currency: "eur",
      },
    },
  });
const send = async (payload) => {
  const res = await webhook(payload, sign(payload));
  return { status: res.status, body: await res.json() };
};

// Importe distinto: se registra para conciliar y el pedido no avanza.
const short = await newOrder("Corto");
const mismatch = await send(sessionEvent("checkout.session.completed", short.id, short.amount - 1, "short"));
check(mismatch.status === 200 && mismatch.body.result === "amount-mismatch", "webhook con importe distinto no paga", JSON.stringify(mismatch.body));
check((await queuedFor(short.id)) === "AWAITING_PAYMENT", "el pedido con importe distinto sigue esperando el pago");

// Dos eventos distintos a la vez para el mismo pedido: un solo cobro (FOR UPDATE en la RPC).
const race = await newOrder("Carrera");
const [a, b] = await Promise.all([
  // Misma sesión, dos eventos distintos: un solo cobro que llega dos veces.
  send(sessionEvent("checkout.session.completed", race.id, race.amount, "race_a", `cs_e2e_race_${race.id}`)),
  send(sessionEvent("checkout.session.completed", race.id, race.amount, "race_b", `cs_e2e_race_${race.id}`)),
]);
const results = [a.body.result, b.body.result].sort();
check(JSON.stringify(results) === JSON.stringify(["duplicate", "mark-paid"]), "dos eventos simultáneos: uno paga y el otro es duplicado", JSON.stringify(results));
const { data: racePayments } = await admin.from("payments").select("status").eq("order_id", race.id).eq("status", "succeeded");
check(racePayments?.length === 1, "un solo cobro con eventos simultáneos", `${racePayments?.length}`);

// Sesión caducada: cancela el pedido sin pagar.
const late = await newOrder("Caduca");
const expired = await send(sessionEvent("checkout.session.expired", late.id, late.amount, "exp"));
check(expired.status === 200 && expired.body.result === "cancelled", "webhook expired cancela el pedido", JSON.stringify(expired.body));
check((await queuedFor(late.id)) === "CANCELLED", "el pedido caducado queda CANCELLED");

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

// ---------- Cancelación y reembolso (ADR 0012) ----------
// Despierta al worker hasta que el reembolso de un pedido quede como se espera.
async function waitForRefunds(orderId, predicate, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await kickWorker();
    const { data } = await admin.from("refunds").select("reason, status, amount_minor, provider_refund_id").eq("order_id", orderId);
    if (data && predicate(data)) return data;
    await sleep(500);
  }
  return null;
}

const toCancel = await newOrder("Cancela");
const paidToCancel = await toCancel.buyer.functions.invoke("create-checkout", { body: { order_id: toCancel.id } });
check(paidToCancel.data?.result === "mark-paid", "pedido pagado para cancelar", JSON.stringify(paidToCancel.data));

const outsider = await stranger.rpc("request_order_cancellation", { p_order_id: toCancel.id });
check(outsider.data === "order-not-found", "no se cancela un pedido ajeno", JSON.stringify(outsider.data ?? outsider.error?.message));
check((await queuedFor(toCancel.id)) === "PENDING", "el pedido ajeno sigue intacto");

const cancels = await Promise.all([
  toCancel.buyer.rpc("request_order_cancellation", { p_order_id: toCancel.id }),
  toCancel.buyer.rpc("request_order_cancellation", { p_order_id: toCancel.id }),
]);
const cancelResults = cancels.map((r) => r.data).sort();
check(
  JSON.stringify(cancelResults) === JSON.stringify(["already-cancelled", "cancel-and-refund"]),
  "dos cancelaciones simultáneas: una cancela y la otra no hace nada",
  JSON.stringify(cancels.map((r) => r.data ?? r.error?.message)),
);
const cancelRefunds = await waitForRefunds(toCancel.id, (rows) => rows.every((r) => r.status === "succeeded"));
check(
  cancelRefunds?.length === 1 && cancelRefunds[0].reason === "USER_CANCELLED" &&
    cancelRefunds[0].amount_minor === toCancel.amount && cancelRefunds[0].provider_refund_id?.startsWith("fake_re_"),
  "el worker ejecuta un único reembolso por el importe cobrado",
  JSON.stringify(cancelRefunds),
);
check((await queuedFor(toCancel.id)) === "REFUNDED", "el pedido cancelado queda REFUNDED");
const { data: cancelledShipment } = await admin.from("shipments").select("status").eq("order_id", toCancel.id).single();
check(cancelledShipment?.status === "CANCELLED", "su envío queda cancelado", cancelledShipment?.status);
// Carrera worker/cancelación: el order.created encolado al pagar (antes de cancelar) convivía
// en pgmq con refund.requested; al despertar el worker no debe haber ejecutado ningún paso.
const { data: stepsAfterLate } = await admin.from("order_event_steps").select("step").eq("order_id", toCancel.id);
check(
  (stepsAfterLate?.length ?? 0) === 0,
  "el worker no ejecuta pasos de un pedido que ya no está en curso",
  stepsAfterLate?.map((s) => s.step).join(","),
);
check((await queuedFor(toCancel.id)) === "REFUNDED", "y el pedido sigue REFUNDED");
const { error: directEnqueueError } = await admin.rpc("enqueue_order_event", { p_order_id: toCancel.id });
check(
  directEnqueueError?.code === "42501",
  "service_role ya no puede invocar enqueue_order_event directamente",
  directEnqueueError?.code ?? "aceptada",
);

// Cobro huérfano: cancelar sin pagar y pagar después esa sesión.
const orphan = await newOrder("Huerfano");
const unpaidCancel = await orphan.buyer.rpc("request_order_cancellation", { p_order_id: orphan.id });
check(unpaidCancel.data === "cancel-unpaid", "cancelar sin pagar no reembolsa nada", JSON.stringify(unpaidCancel.data));
const latePay = await send(sessionEvent("checkout.session.completed", orphan.id, orphan.amount, "orphan"));
check(latePay.body.result === "not-payable", "un pago tardío no reabre el pedido", JSON.stringify(latePay.body));
// El webhook registra el cobro como de Stripe; aquí el worker solo tiene el proveedor fake, así que
// no puede devolverlo: queda pendiente en la DLQ (nunca un reembolso fingido) y el pedido no cambia.
const orphanRefunds = await waitForRefunds(orphan.id, (rows) => rows.length === 1);
await kickWorker();
const { data: orphanAfter } = await admin.from("refunds").select("reason, status").eq("order_id", orphan.id);
check(
  orphanAfter?.length === 1 && orphanAfter[0].reason === "ORPHAN_PAYMENT" && orphanAfter[0].status === "pending",
  "el pago tardío crea su reembolso; sin clave de Stripe queda pendiente",
  JSON.stringify(orphanAfter ?? orphanRefunds),
);
check((await queuedFor(orphan.id)) === "CANCELLED", "y el pedido sigue cancelado, no FAILED");

const { data: shortRefunds } = await admin.from("refunds").select("reason").eq("order_id", short.id);
check(shortRefunds?.length === 1 && shortRefunds[0].reason === "ORPHAN_PAYMENT", "el cobro con importe distinto tiene su reembolso", JSON.stringify(shortRefunds));
check((await queuedFor(short.id)) === "AWAITING_PAYMENT", "y su pedido sigue esperando el pago, no FAILED");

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

async function join(truckId, timeoutMs = 15_000) {
  const channel = createClient(API, ANON_KEY).channel(`telemetry:${truckId}`, { config: { private: true } });
  const received = [];
  channel.on("broadcast", { event: "position" }, ({ payload }) => received.push(payload));
  const status = await new Promise((resolve) => {
    let settled = false;
    const finish = (s) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(s);
    };
    const timer = setTimeout(() => finish("TIMED_OUT"), timeoutMs);
    channel.subscribe((s) => {
      if (s !== "CLOSED") finish(s);
    });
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

// El límite por defecto es 60/min por ventana fija de minuto: 125 peticiones en ráfagas paralelas
// garantizan >60 en al menos una ventana aunque el test cruce el segundo :00.
let limited = false;
for (let sent = 0; sent < 125 && !limited; sent += 15) {
  const batch = Math.min(15, 125 - sent);
  const responses = await Promise.all(
    Array.from({ length: batch }, () => post({ truck_id: orderId, location: { lat: 39.86, lon: -4.02 } })),
  );
  limited = responses.some((r) => r.status === 429);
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
