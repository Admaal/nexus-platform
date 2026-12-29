// Petición al agente sin E/S propia: valida, gasta un turno, ejecuta y audita.
// index.ts conecta Supabase y el modelo; aquí todo se inyecta para poder probarlo.

import { z } from "zod";
import { type AgentMessage, checkAgentInput } from "../../../packages/domain/src/agent.ts";
import { clientIp, redact, sha256Hex } from "../_shared/http.ts";
import { AgentBusyError, type AgentTurn, getPartialToolCalls, type Proposal, type ToolTrace } from "./agent.ts";

export { clientIp, redact };

export interface AuditRow {
  turnId: string;
  outcome: "ok" | "error";
  userMessage: string;
  reply: string | null;
  toolCalls: ToolTrace[];
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number;
}

export interface StreamTurnHooks {
  readonly signal: AbortSignal;
  onDelta(delta: string): void;
  onProposal(proposal: Proposal): void;
}

export interface HandlerDeps {
  /** Hay clave del modelo o AGENT_FAKE=true. */
  enabled: boolean;
  /** IP del cliente (clientIp); solo se usa en claro para Turnstile. */
  ip: string | null;
  /** Pimienta del hash de la IP (AGENT_IP_SALT). */
  ipSalt: string;
  verifyCaptcha(token: string, ip: string | null): Promise<boolean>;
  startChat(ipHash: string): Promise<{ decision: string; chatId?: string }>;
  startTurn(chatId: string, ipHash: string): Promise<{ decision: string; turnId?: string }>;
  /** El chatId solo sirve para agrupar la traza (con hash); el modelo no lo ve. */
  runTurn(messages: AgentMessage[], chatId: string): Promise<AgentTurn>;
  /** Variante en streaming (SSE) con cancelación por cliente. */
  runStreamTurn?(messages: AgentMessage[], chatId: string, hooks: StreamTurnHooks): Promise<AgentTurn>;
  /** Envío de trazas tras responder (EdgeRuntime.waitUntil). Un fallo aquí nunca rompe la respuesta. */
  afterResponse?: (() => void) | undefined;
  audit(row: AuditRow): Promise<void>;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
  model: string;
  now(): number;
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export type StreamHandlerResult =
  | { kind: "json"; status: number; body: Record<string, unknown> }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> };

const bodySchema = z.object({
  chatId: z.uuid().optional(),
  captchaToken: z.string().min(1).max(2048).optional(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })),
});

const encoder = new TextEncoder();

export function formatSseEvent(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Clave de pruebas de Cloudflare Turnstile que siempre aprueba: prohibida fuera de modo fake. */
const DUMMY_TURNSTILE_SECRET = "1x0000000000000000000000000000000AA";
const LOCAL_TURNSTILE_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export interface TurnstileVerifyParams {
  readonly token: string;
  readonly ip: string | null;
  readonly secret: string;
  readonly fake: boolean;
  readonly expectedHostname?: string | null;
  readonly fetcher?: typeof fetch;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

export async function verifyTurnstileToken({
  token,
  ip,
  secret,
  fake,
  expectedHostname,
  fetcher = fetch,
  log,
}: TurnstileVerifyParams): Promise<boolean> {
  const trimmedSecret = secret.trim();
  const trimmedHost = expectedHostname?.trim().toLowerCase() ?? "";
  if (!trimmedSecret || (!fake && trimmedSecret === DUMMY_TURNSTILE_SECRET)) {
    log("error", "agent.turnstile_dummy_secret");
    return false;
  }
  // En producción (!fake) exigimos un hostname público configurado (fail-closed, nunca loopback/null).
  if (!fake && (!trimmedHost || LOCAL_TURNSTILE_HOSTS.has(trimmedHost))) {
    log("error", "agent.turnstile_missing_hostname");
    return false;
  }
  try {
    const res = await fetcher("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: trimmedSecret, response: token, ...(ip ? { remoteip: ip } : {}) }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      log("warn", "agent.turnstile_http", { status: res.status });
      return false;
    }
    const result = (await res.json()) as { success?: boolean; hostname?: string; "error-codes"?: string[] };
    if (result.success !== true) {
      log("warn", "agent.turnstile", { codes: result["error-codes"] ?? [] });
      return false;
    }
    if (!fake && result.hostname?.toLowerCase() !== trimmedHost) {
      log("warn", "agent.turnstile_hostname_mismatch", { got: result.hostname ?? null });
      return false;
    }
    return true;
  } catch (error) {
    log("error", "agent.turnstile_unreachable", { error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/** sha256(ip + pimienta) en hex: cuenta turnos por IP sin guardar la IP. */
export function hashIp(ip: string, salt: string): Promise<string> {
  return sha256Hex(`${salt}:${ip}`);
}

type PreparedTurn =
  | { ok: false; result: HandlerResult }
  | { ok: true; messages: AgentMessage[]; chatId: string; turnId: string; userMessage: string; started: number };

async function prepareTurn(rawBody: unknown, deps: HandlerDeps): Promise<PreparedTurn> {
  if (!deps.enabled) {
    deps.log("error", "agent.disabled", { reason: "GOOGLE_GENERATIVE_AI_API_KEY (o AGENT_FAKE=true), TURNSTILE_SECRET_KEY y AGENT_IP_SALT" });
    return { ok: false, result: { status: 503, body: { error: "AGENT_DISABLED" } } };
  }

  const parsed = bodySchema.safeParse(rawBody);
  if (!parsed.success) return { ok: false, result: { status: 400, body: { error: "INVALID_BODY" } } };
  const messages = parsed.data.messages;
  const check = checkAgentInput(messages);
  if (!check.ok) return { ok: false, result: { status: 400, body: { error: "INVALID_MESSAGES", reason: check.reason } } };

  // Sin IP no hay límite por conexión: mejor rechazar que meter a todos en un mismo cupo «desconocido».
  if (!deps.ip) {
    deps.log("warn", "agent.client_unknown");
    return { ok: false, result: { status: 400, body: { error: "CLIENT_UNKNOWN" } } };
  }
  const ipHash = await hashIp(deps.ip, deps.ipSalt);
  let chatId = parsed.data.chatId;
  if (!chatId) {
    // Un chat nuevo solo acepta el primer mensaje del usuario: evita prefill spoofing del asistente en turno 1.
    if (messages.length !== 1) {
      return { ok: false, result: { status: 400, body: { error: "INVALID_MESSAGES", reason: "new-chat-single-message" } } };
    }
    // Un chat nuevo exige Turnstile: así un bot no abre chats en bucle con sesiones anónimas.
    const token = parsed.data.captchaToken;
    if (!token) return { ok: false, result: { status: 400, body: { error: "CAPTCHA_REQUIRED" } } };
    if (!(await deps.verifyCaptcha(token, deps.ip))) {
      deps.log("warn", "agent.captcha_failed");
      return { ok: false, result: { status: 403, body: { error: "CAPTCHA_FAILED" } } };
    }
    const chat = await deps.startChat(ipHash);
    if (chat.decision !== "ok" || !chat.chatId) {
      deps.log("warn", "agent.quota", { decision: chat.decision });
      return { ok: false, result: { status: 429, body: { error: chat.decision } } };
    }
    chatId = chat.chatId;
  }

  const quota = await deps.startTurn(chatId, ipHash);
  if (quota.decision !== "ok" || !quota.turnId) {
    deps.log("warn", "agent.quota", { decision: quota.decision });
    return { ok: false, result: { status: quota.decision === "chat-not-found" ? 409 : 429, body: { error: quota.decision } } };
  }

  return {
    ok: true,
    messages,
    chatId,
    turnId: quota.turnId,
    userMessage: messages[messages.length - 1]?.content ?? "",
    started: deps.now(),
  };
}

function safeAfterResponse(deps: HandlerDeps): void {
  try {
    deps.afterResponse?.();
  } catch {
    // Las trazas son opcionales: nunca deciden la respuesta.
  }
}

async function auditSafe(deps: HandlerDeps, row: AuditRow): Promise<void> {
  try {
    await deps.audit(row);
  } catch (auditErr: unknown) {
    deps.log("error", "agent.audit_failed", {
      turnId: row.turnId,
      error: redact(auditErr instanceof Error ? auditErr.message : String(auditErr)),
    });
  }
}

export async function handleAgentRequest(rawBody: unknown, deps: HandlerDeps): Promise<HandlerResult> {
  const prep = await prepareTurn(rawBody, deps);
  if (!prep.ok) return prep.result;
  try {
    return await runAndAudit(deps, prep.messages, prep.chatId, prep.turnId, prep.userMessage, prep.started);
  } finally {
    safeAfterResponse(deps);
  }
}

export async function handleAgentStreamRequest(
  rawBody: unknown,
  deps: HandlerDeps,
  clientSignal?: AbortSignal,
): Promise<StreamHandlerResult> {
  const prep = await prepareTurn(rawBody, deps);
  if (!prep.ok) return { kind: "json", ...prep.result };

  const streamAbort = new AbortController();
  const onClientAbort = () => streamAbort.abort(clientSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  if (clientSignal) {
    if (clientSignal.aborted) onClientAbort();
    else clientSignal.addEventListener("abort", onClientAbort, { once: true });
  }

  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const push = (event: string, data: unknown) => {
        if (closed || streamAbort.signal.aborted) return;
        try {
          controller.enqueue(formatSseEvent(event, data));
        } catch {
          closed = true;
        }
      };

      push("meta", { chatId: prep.chatId });
      try {
        const turn = deps.runStreamTurn
          ? await deps.runStreamTurn(prep.messages, prep.chatId, {
            signal: streamAbort.signal,
            onDelta: (text) => push("delta", { text }),
            onProposal: (proposal) => push("proposal", { proposal }),
          })
          : await deps.runTurn(prep.messages, prep.chatId);

        if (!deps.runStreamTurn) {
          for (const proposal of turn.proposals) push("proposal", { proposal });
          if (turn.reply) push("delta", { text: turn.reply });
        }

        await auditSafe(deps, {
          turnId: prep.turnId,
          outcome: "ok",
          userMessage: prep.userMessage,
          reply: turn.reply,
          toolCalls: turn.toolCalls,
          model: turn.model ?? deps.model,
          inputTokens: turn.usage.inputTokens,
          outputTokens: turn.usage.outputTokens,
          durationMs: deps.now() - prep.started,
        });
        deps.log("info", "agent.turn", { turnId: prep.turnId, tools: turn.toolCalls.map((t) => t.name), stream: true });
        push("done", { reply: turn.reply, proposals: turn.proposals });
      } catch (error) {
        const isClientAbort = streamAbort.signal.aborted;
        if (isClientAbort) {
          deps.log("info", "agent.aborted", { turnId: prep.turnId, stream: true });
        } else {
          const message = redact(error instanceof Error ? error.message : String(error));
          deps.log("error", "agent.failed", { turnId: prep.turnId, error: message, stream: true });
        }
        await auditSafe(deps, {
          turnId: prep.turnId,
          outcome: "error",
          userMessage: prep.userMessage,
          reply: null,
          toolCalls: getPartialToolCalls(error),
          model: deps.model,
          inputTokens: null,
          outputTokens: null,
          durationMs: deps.now() - prep.started,
        });
        if (!isClientAbort) {
          push("error", { error: error instanceof AgentBusyError ? "AGENT_BUSY" : "AGENT_FAILED" });
        }
      } finally {
        clientSignal?.removeEventListener("abort", onClientAbort);
        safeAfterResponse(deps);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // El lector ya cerró el stream.
          }
        }
      }
    },
    cancel() {
      closed = true;
      streamAbort.abort(new DOMException("Stream cancelled", "AbortError"));
    },
  });

  return { kind: "stream", stream };
}

async function runAndAudit(
  deps: HandlerDeps,
  messages: AgentMessage[],
  chatId: string,
  turnId: string,
  userMessage: string,
  started: number,
): Promise<HandlerResult> {
  const quota = { turnId };
  try {
    const turn = await deps.runTurn(messages, chatId);
    await auditSafe(deps, {
      turnId: quota.turnId,
      outcome: "ok",
      userMessage,
      reply: turn.reply,
      toolCalls: turn.toolCalls,
      model: turn.model ?? deps.model,
      inputTokens: turn.usage.inputTokens,
      outputTokens: turn.usage.outputTokens,
      durationMs: deps.now() - started,
    });
    deps.log("info", "agent.turn", { turnId: quota.turnId, tools: turn.toolCalls.map((t) => t.name) });
    return { status: 200, body: { chatId, reply: turn.reply, proposals: turn.proposals } };
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    deps.log("error", "agent.failed", { turnId: quota.turnId, error: message });
    await auditSafe(deps, {
      turnId: quota.turnId,
      outcome: "error",
      userMessage,
      reply: null,
      toolCalls: getPartialToolCalls(error),
      model: deps.model,
      inputTokens: null,
      outputTokens: null,
      durationMs: deps.now() - started,
    });
    return error instanceof AgentBusyError
      ? { status: 503, body: { error: "AGENT_BUSY" } }
      : { status: 502, body: { error: "AGENT_FAILED" } };
  }
}
