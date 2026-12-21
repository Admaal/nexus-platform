// Agente de postventa (ADR 0013). Lee y propone con el JWT de la persona; nunca ejecuta acciones.
// Modelo: Gemini con GOOGLE_GENERATIVE_AI_API_KEY, o el modelo fake con AGENT_FAKE=true (solo local y CI).
// Sin ninguno de los dos responde 503. Un chat nuevo exige Cloudflare Turnstile (TURNSTILE_SECRET_KEY) y los
// límites por IP usan sha256(ip + AGENT_IP_SALT); sin esos dos secretos también responde 503 (ADR 0014).
// Trazas OTel a Langfuse con LANGFUSE_PUBLIC_KEY y LANGFUSE_SECRET_KEY; sin ellas no hay trazas (ADR 0015).

import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createClient } from "npm:@supabase/supabase-js@2";
import { orderRef } from "../../../packages/domain/src/orderRef.ts";
import { allowedOriginsFromEnv, corsHeadersFor, createTimedFetch, json, log, preflight, readTextWithLimit, redact } from "../_shared/http.ts";
import {
  type AgentData,
  type OrderSummary,
  type ProposalResult,
  runAgentTurn,
  runWithFallback,
  streamAgentTurn,
} from "./agent.ts";
import { fakeAgentModel } from "./fakeModel.ts";
import { clientIp, type HandlerDeps, handleAgentRequest, handleAgentStreamRequest, verifyTurnstileToken } from "./handler.ts";
import { otlpConfig, sessionHash, startTelemetry } from "./telemetry.ts";

const MAX_BODY_BYTES = 16_384;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const apiKey = Deno.env.get("GOOGLE_GENERATIVE_AI_API_KEY");
const fake = Deno.env.get("AGENT_FAKE") === "true";
const modelId = Deno.env.get("AGENT_MODEL") ?? "gemini-3.5-flash-lite";
// Respaldo si el principal está saturado (503 «high demand»); igual al principal = sin respaldo.
const fallbackModelId = Deno.env.get("AGENT_FALLBACK_MODEL") ?? "gemini-3.5-flash";
const turnstileSecret = (Deno.env.get("TURNSTILE_SECRET_KEY") ?? "").trim();
const ipSalt = (Deno.env.get("AGENT_IP_SALT") ?? "").trim();
const rawStoreUrl = (Deno.env.get("STORE_URL") ?? "").trim().replace(/\/$/, "");
const storeUrl = rawStoreUrl || "http://localhost:5173";
const envOrigins = allowedOriginsFromEnv((key) => Deno.env.get(key));
const allowedOrigins = envOrigins.length > 0 ? envOrigins : [storeUrl];
const expectedTurnstileHostname = (() => {
  if (!rawStoreUrl) return null;
  try {
    return new URL(rawStoreUrl).hostname;
  } catch {
    return null;
  }
})();

const otlp = otlpConfig((key) => Deno.env.get(key));
const otel = otlp ? startTelemetry(otlp, (msg, fields) => log("warn", msg, fields)) : null;
/** Supabase Edge Runtime: deja trabajo en marcha tras responder sin retrasar la respuesta. */
const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil(promise: Promise<unknown>): void } }).EdgeRuntime;

function verifyTurnstile(token: string, ip: string | null): Promise<boolean> {
  return verifyTurnstileToken({
    token,
    ip,
    secret: turnstileSecret,
    fake,
    expectedHostname: expectedTurnstileHostname,
    log,
  });
}

const timedFetch = createTimedFetch(10_000);
const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
  global: { fetch: timedFetch },
});
const google = apiKey ? createGoogleGenerativeAI({ apiKey }) : null;

// deno-lint-ignore no-explicit-any
function dataFor(asUser: any): AgentData {
  return {
    async listOrders() {
      const { data, error } = await asUser
        .from("orders")
        .select("id, status, total, created_at, shipments(status)")
        .order("created_at", { ascending: false })
        .limit(10);
      if (error) throw new Error(`orders: ${error.message}`);
      return (data ?? []).map((o: {
        id: string;
        status: string;
        total: number;
        created_at: string;
        shipments: { status: string }[] | { status: string } | null;
      }): OrderSummary => ({
        ref: orderRef(o.id),
        status: o.status,
        total: Number(o.total),
        createdAt: o.created_at,
        shipmentStatus: (Array.isArray(o.shipments) ? o.shipments[0]?.status : o.shipments?.status) ?? null,
      }));
    },
    async shipmentStatus(ref) {
      const orders = await this.listOrders();
      const order = orders.find((o) => o.ref === ref);
      return order ? { found: true, orderStatus: order.status, shipmentStatus: order.shipmentStatus } : { found: false };
    },
    async proposeCancellation(ref, traceparent) {
      const args = traceparent ? { p_order_ref: ref, p_traceparent: traceparent } : { p_order_ref: ref };
      const { data, error } = await asUser.rpc("propose_order_cancellation", args);
      if (error) throw new Error(`propose: ${error.message}`);
      return data as ProposalResult;
    },
  };
}

Deno.serve(async (req: Request) => {
  const corsOpts = { req, allowedOrigins };
  if (req.method === "OPTIONS") return preflight(req, allowedOrigins);
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, corsOpts);

  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "AUTH_REQUIRED" }, 401, corsOpts);

  // Cliente con el JWT de la persona: la RLS y auth.uid() deciden qué pedidos ve y puede proponer.
  const asUser = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authorization }, fetch: timedFetch },
  });
  const models = fake
    ? [{ id: "fake-agent", model: fakeAgentModel() }]
    : google
      ? [modelId, fallbackModelId].filter((id, i, all) => id && all.indexOf(id) === i).map((id) => ({ id, model: google(id) }))
      : [];
  const model = models[0]?.model ?? null;

  let userId: string | undefined;
  try {
    // deno-lint-ignore no-explicit-any
    const { data: who, error: authError } = await (asUser.auth as any).getUser();
    if (authError && !who?.user) {
      const status = Number((authError as { status?: unknown }).status);
      if (status >= 500) {
        log("error", "agent.auth_unavailable", { error: redact(String(authError.message ?? "auth")) });
        return json({ error: "AGENT_FAILED" }, 503, corsOpts);
      }
    }
    userId = who?.user?.id;
  } catch (err) {
    log("error", "agent.auth_failed", { error: redact(err instanceof Error ? err.message : String(err)) });
    return json({ error: "AGENT_FAILED" }, 503, corsOpts);
  }
  if (!userId) return json({ error: "AUTH_REQUIRED" }, 401, corsOpts);

  let rawText: Awaited<ReturnType<typeof readTextWithLimit>>;
  try {
    rawText = await readTextWithLimit(req, MAX_BODY_BYTES);
  } catch {
    return json({ error: "INVALID_BODY" }, 400, corsOpts);
  }
  if (!rawText.ok) return json({ error: "PAYLOAD_TOO_LARGE" }, 413, corsOpts);
  let rawBody: unknown = null;
  try {
    rawBody = JSON.parse(rawText.text);
  } catch {
    rawBody = null;
  }
  const deps: HandlerDeps = {
    enabled: model !== null && turnstileSecret !== "" && ipSalt !== "",
    ip: clientIp(req.headers),
    ipSalt,
    verifyCaptcha: verifyTurnstile,
    async startChat(ipHash) {
      const { data, error } = await admin.rpc("start_agent_chat", { p_user: userId, p_ip_hash: ipHash });
      if (error || !data) throw new Error(`start_agent_chat: ${error?.message ?? "empty response"}`);
      return { decision: data.decision, chatId: data.chat_id };
    },
    model: fake ? "fake-agent" : modelId,
    now: () => Date.now(),
    log,
    async startTurn(chatId, ipHash) {
      const { data, error } = await admin.rpc("start_agent_turn", { p_user: userId, p_chat: chatId, p_ip_hash: ipHash });
      if (error || !data) throw new Error(`start_agent_turn: ${error?.message ?? "empty response"}`);
      return { decision: data.decision, turnId: data.turn_id };
    },
    runTurn: async (messages, chatId) => {
      const sessionId = otel ? await sessionHash(chatId, ipSalt) : "";
      let fallbackFrom: string | undefined;
      const { result, modelId: used } = await runWithFallback(
        models,
        (m) =>
          runAgentTurn({
            model: m,
            data: dataFor(asUser),
            messages,
            signal: req.signal,
            telemetry: otel
              ? otel.forTurn({ sessionId, ...(fallbackFrom ? { fallbackFrom } : {}) })
              : undefined,
          }),
        (from, to) => {
          fallbackFrom = from;
          log("warn", "agent.fallback", { from, to, reason: "model-busy" });
        },
      );
      return { ...result, model: used };
    },
    runStreamTurn: async (messages, chatId, hooks) => {
      const sessionId = otel ? await sessionHash(chatId, ipSalt) : "";
      let fallbackFrom: string | undefined;
      const { result, modelId: used } = await runWithFallback(
        models,
        (m) =>
          streamAgentTurn({
            model: m,
            data: dataFor(asUser),
            messages,
            signal: hooks.signal,
            onDelta: hooks.onDelta,
            onProposal: hooks.onProposal,
            telemetry: otel
              ? otel.forTurn({ sessionId, ...(fallbackFrom ? { fallbackFrom } : {}) })
              : undefined,
          }),
        (from, to) => {
          fallbackFrom = from;
          log("warn", "agent.fallback", { from, to, reason: "model-busy" });
        },
      );
      return { ...result, model: used };
    },
    afterResponse: otel
      ? () => {
        const flush = otel.flush();
        if (edgeRuntime) edgeRuntime.waitUntil(flush);
      }
      : undefined,
    async audit(row) {
      const { error } = await admin.from("agent_turns").update({
        outcome: row.outcome,
        user_message: row.userMessage,
        reply: row.reply,
        tool_calls: row.toolCalls,
        model: row.model,
        input_tokens: row.inputTokens,
        output_tokens: row.outputTokens,
        duration_ms: row.durationMs,
      }).eq("id", row.turnId);
      if (error) log("error", "agent.audit_failed", { turnId: row.turnId, error: error.message });
    },
  };

  const wantsStream = req.headers.get("accept")?.toLowerCase().includes("text/event-stream") ?? false;
  if (wantsStream) {
    const res = await handleAgentStreamRequest(rawBody, deps, req.signal).catch((error: unknown) => {
      log("error", "agent.unexpected", { error: error instanceof Error ? error.name : "unknown" });
      return { kind: "json" as const, status: 502, body: { error: "AGENT_FAILED" } };
    });
    if (res.kind === "json") return json(res.body, res.status, corsOpts);
    return new Response(res.stream, {
      status: 200,
      headers: {
        ...corsHeadersFor(req, allowedOrigins),
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const result = await handleAgentRequest(rawBody, deps).catch((error: unknown) => {
    log("error", "agent.unexpected", { error: error instanceof Error ? error.name : "unknown" });
    return { status: 502, body: { error: "AGENT_FAILED" } };
  });

  return json(result.body, result.status, corsOpts);
});
