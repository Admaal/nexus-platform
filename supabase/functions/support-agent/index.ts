// Agente de postventa (ADR 0013). Lee y propone con el JWT de la persona; nunca ejecuta acciones.
// Modelo: Gemini con GOOGLE_GENERATIVE_AI_API_KEY (tiene precedencia), o el modelo fake con AGENT_FAKE=true
// (solo permitido en local/CI). Sin ninguno de los dos responde 503. Un chat nuevo exige Cloudflare Turnstile
// (TURNSTILE_SECRET_KEY) y los límites por IP usan sha256(ip + AGENT_IP_SALT); sin ambos también responde 503.
// Trazas OTel a Langfuse con LANGFUSE_PUBLIC_KEY y LANGFUSE_SECRET_KEY; sin ellas no hay trazas (ADR 0015).

import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LanguageModel } from "ai";
import { orderRef } from "../../../packages/domain/src/orderRef.ts";
import { isFakeAllowed, isLocalRuntime, requireHttpsOrLocalUrl } from "../_shared/env.ts";
import { allowedOriginsFromEnv, corsHeadersFor, createTimedFetch, json, log, preflight, readTextWithLimit, redact } from "../_shared/http.ts";
import { createAdminClient, createUserClient, verifyBearerUser } from "../_shared/supabase.ts";
import {
  AGENT_TOTAL_DEADLINE_MS,
  AGENT_TURN_TIMEOUT_MS,
  type AgentData,
  type AgentTurn,
  type OrderSummary,
  type ProposalResult,
  runAgentTurn,
  runWithFallback,
  streamAgentTurn,
} from "./agent.ts";
import { clientIp, type HandlerDeps, handleAgentRequest, handleAgentStreamRequest, verifyTurnstileToken } from "./handler.ts";
import { otlpConfig, sessionHash, startTelemetry, type TurnTelemetry } from "./telemetry.ts";

const MAX_BODY_BYTES = 16_384;
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const ANON_KEY = (Deno.env.get("SUPABASE_ANON_KEY") ?? "").trim();
const apiKey = (Deno.env.get("GOOGLE_GENERATIVE_AI_API_KEY") ?? "").trim();
const google = apiKey ? createGoogleGenerativeAI({ apiKey }) : null;
// Gemini real tiene siempre precedencia sobre AGENT_FAKE; el modo fake solo se permite en local/CI.
const fake = !google && isFakeAllowed(Deno.env.get("AGENT_FAKE"), SUPABASE_URL);
const modelId = (Deno.env.get("AGENT_MODEL") ?? "gemini-3.5-flash-lite").trim();
// Respaldo si el principal está saturado (503 «high demand»); igual al principal = sin respaldo.
const fallbackModelId = (Deno.env.get("AGENT_FALLBACK_MODEL") ?? "gemini-3.5-flash").trim();
const turnstileSecret = (Deno.env.get("TURNSTILE_SECRET_KEY") ?? "").trim();
const ipSalt = (Deno.env.get("AGENT_IP_SALT") ?? "").trim();
const storeUrl = requireHttpsOrLocalUrl(Deno.env.get("STORE_URL"), SUPABASE_URL, "http://localhost:5173");
const envOrigins = allowedOriginsFromEnv((key) => Deno.env.get(key), ["STORE_URL"], { allowHttp: isLocalRuntime(SUPABASE_URL) });
const allowedOrigins = envOrigins.length > 0 ? envOrigins : storeUrl ? [storeUrl] : [];
const expectedTurnstileHostname = (() => {
  if (!storeUrl) return null;
  try {
    return new URL(storeUrl).hostname;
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
const admin = createAdminClient(SUPABASE_URL, (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim(), timedFetch);

const fakeModelFactory: (() => LanguageModel) | null = fake
  ? (await import("./fakeModel.ts")).fakeAgentModel
  : null;

interface OrderRow {
  readonly id: string;
  readonly status: string;
  readonly total: number | string;
  readonly created_at: string;
  readonly shipments: { readonly status: string }[] | { readonly status: string } | null;
}

function firstShipmentStatus(shipments: OrderRow["shipments"]): string | null {
  return (Array.isArray(shipments) ? shipments[0]?.status : shipments?.status) ?? null;
}

function dataFor(asUser: SupabaseClient): AgentData {
  return {
    async listOrders() {
      const { data, error } = await asUser
        .from("orders")
        .select("id, status, total, created_at, shipments(status)")
        .order("created_at", { ascending: false })
        .limit(10);
      if (error) throw new Error(`orders: ${error.message}`);
      return ((data ?? []) as OrderRow[]).map((o): OrderSummary => ({
        ref: orderRef(o.id),
        status: o.status,
        total: Number(o.total),
        createdAt: o.created_at,
        shipmentStatus: firstShipmentStatus(o.shipments),
      }));
    },
    async shipmentStatus(ref) {
      const prefix = ref.toLowerCase();
      if (!/^[0-9a-f]{8}$/.test(prefix)) return { found: false };
      // Rango UUID exacto sobre la PK: encuentra cualquier pedido propio aunque tenga más de 10.
      const { data, error } = await asUser
        .from("orders")
        .select("id, status, shipments(status)")
        .gte("id", `${prefix}-0000-0000-0000-000000000000`)
        .lte("id", `${prefix}-ffff-ffff-ffff-ffffffffffff`)
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(`shipmentStatus: ${error.message}`);
      if (!data) return { found: false };
      const row = data as Pick<OrderRow, "id" | "status" | "shipments">;
      return {
        found: true,
        orderStatus: row.status,
        shipmentStatus: firstShipmentStatus(row.shipments),
      };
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

  const models: { id: string; model: LanguageModel }[] = google
    ? [modelId, fallbackModelId].filter((id, i, all) => id && all.indexOf(id) === i).map((id) => ({ id, model: google(id) }))
    : fakeModelFactory
      ? [{ id: "fake-agent", model: fakeModelFactory() }]
      : [];
  const enabled = models.length > 0 && turnstileSecret !== "" && ipSalt !== "";
  if (!enabled) {
    log("error", "agent.disabled", { reason: "GOOGLE_GENERATIVE_AI_API_KEY (o AGENT_FAKE=true), TURNSTILE_SECRET_KEY y AGENT_IP_SALT" });
    return json({ error: "AGENT_DISABLED" }, 503, corsOpts);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "AUTH_REQUIRED" }, 401, corsOpts);

  // Cliente con el JWT de la persona: la RLS y auth.uid() deciden qué pedidos ve y puede proponer.
  const asUser = createUserClient(SUPABASE_URL, ANON_KEY, authorization, timedFetch);

  const verified = await verifyBearerUser(authorization, (jwt) => asUser.auth.getUser(jwt));
  if (!verified.ok) {
    if (verified.status === 503) {
      log("error", "agent.auth_unavailable", { error: redact(verified.error) });
      return json({ error: "AGENT_FAILED" }, 503, corsOpts);
    }
    return json({ error: "AUTH_REQUIRED" }, 401, corsOpts);
  }
  const userId = verified.userId;

  let rawText: Awaited<ReturnType<typeof readTextWithLimit>>;
  try {
    rawText = await readTextWithLimit(req, MAX_BODY_BYTES);
  } catch {
    return json({ error: "INVALID_BODY" }, 400, corsOpts);
  }
  if (!rawText.ok) return json({ error: "PAYLOAD_TOO_LARGE" }, 413, corsOpts);
  let rawBody: unknown;
  try {
    rawBody = JSON.parse(rawText.text);
  } catch {
    rawBody = null;
  }

  async function executeWithFallback(
    chatId: string,
    run: (selectedModel: LanguageModel, timeoutMs: number, telemetry: TurnTelemetry | undefined) => Promise<AgentTurn>,
  ): Promise<AgentTurn> {
    const sessionId = otel ? await sessionHash(chatId, ipSalt) : "";
    let fallbackFrom: string | undefined;
    const { result, modelId: used } = await runWithFallback(
      models,
      (m, remainingMs) =>
        run(
          m,
          Math.min(AGENT_TURN_TIMEOUT_MS, remainingMs),
          otel ? otel.forTurn({ sessionId, ...(fallbackFrom ? { fallbackFrom } : {}) }) : undefined,
        ),
      (from, to) => {
        fallbackFrom = from;
        log("warn", "agent.fallback", { from, to, reason: "model-busy" });
      },
      { totalTimeoutMs: AGENT_TOTAL_DEADLINE_MS },
    );
    return { ...result, model: used };
  }

  const onToolError = (toolName: string, error: unknown) => {
    log("error", "agent.tool_failed", {
      tool: toolName,
      error: redact(error instanceof Error ? error.message : String(error)),
    });
  };

  const deps: HandlerDeps = {
    enabled,
    ip: clientIp(req.headers),
    ipSalt,
    verifyCaptcha: verifyTurnstile,
    async startChat(ipHash) {
      const { data, error } = await admin.rpc("start_agent_chat", { p_user: userId, p_ip_hash: ipHash });
      if (error || !data) throw new Error(`start_agent_chat: ${error?.message ?? "empty response"}`);
      return { decision: data.decision, chatId: data.chat_id };
    },
    model: models[0]?.id ?? "fake-agent",
    now: () => Date.now(),
    log,
    async startTurn(chatId, ipHash) {
      const { data, error } = await admin.rpc("start_agent_turn", { p_user: userId, p_chat: chatId, p_ip_hash: ipHash });
      if (error || !data) throw new Error(`start_agent_turn: ${error?.message ?? "empty response"}`);
      return { decision: data.decision, turnId: data.turn_id };
    },
    runTurn: (messages, chatId) =>
      executeWithFallback(chatId, (m, timeoutMs, telemetry) =>
        runAgentTurn({
          model: m,
          data: dataFor(asUser),
          messages,
          timeoutMs,
          signal: req.signal,
          telemetry,
          onToolError,
        })),
    runStreamTurn: (messages, chatId, hooks) =>
      executeWithFallback(chatId, (m, timeoutMs, telemetry) =>
        streamAgentTurn({
          model: m,
          data: dataFor(asUser),
          messages,
          timeoutMs,
          signal: hooks.signal,
          onDelta: hooks.onDelta,
          onProposal: hooks.onProposal,
          telemetry,
          onToolError,
        })),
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
      if (error) log("error", "agent.audit_failed", { turnId: row.turnId, error: redact(error.message) });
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
