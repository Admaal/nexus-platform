// Petición al agente sin E/S propia: valida, gasta un turno, ejecuta y audita.
// index.ts conecta Supabase y el modelo; aquí todo se inyecta para poder probarlo.

import { z } from "zod";
import { type AgentMessage, checkAgentInput } from "../../../packages/domain/src/agent.ts";
import { AgentBusyError, type AgentTurn, type Proposal, type ToolTrace } from "./agent.ts";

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
  afterResponse?(): void;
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
  chatId: z.string().uuid().optional(),
  captchaToken: z.string().min(1).max(2048).optional(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })),
});

const encoder = new TextEncoder();

export function formatSseEvent(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Las claves de Google empiezan por AIza; nunca deben llegar a logs ni a la auditoría. */
export function redact(text: string): string {
  return text.replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted]");
}

/**
 * IP del cliente en la que se puede confiar. En Supabase, cf-connecting-ip la fija Cloudflare y sustituye
 * lo que mande el cliente. Si no está, se usa la última entrada de x-forwarded-for, que añade el proxy;
 * la primera la puede escribir cualquiera y serviría para esquivar el límite por IP.
 */
export function clientIp(headers: Headers): string | null {
  const cf = headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const forwarded = (headers.get("x-forwarded-for") ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  return forwarded.at(-1) ?? null;
}

/** sha256(ip + pimienta) en hex: cuenta turnos por IP sin guardar la IP. */
export async function hashIp(ip: string, salt: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${salt}:${ip}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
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

        await deps.audit({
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
        const message = redact(error instanceof Error ? error.message : String(error));
        deps.log("error", "agent.failed", { turnId: prep.turnId, error: message, stream: true });
        await deps.audit({
          turnId: prep.turnId,
          outcome: "error",
          userMessage: prep.userMessage,
          reply: null,
          toolCalls: [],
          model: deps.model,
          inputTokens: null,
          outputTokens: null,
          durationMs: deps.now() - prep.started,
        }).catch(() => undefined);
        push("error", { error: error instanceof AgentBusyError ? "AGENT_BUSY" : "AGENT_FAILED" });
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
    await deps.audit({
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
    await deps.audit({
      turnId: quota.turnId,
      outcome: "error",
      userMessage,
      reply: null,
      toolCalls: [],
      model: deps.model,
      inputTokens: null,
      outputTokens: null,
      durationMs: deps.now() - started,
    }).catch(() => undefined);
    return error instanceof AgentBusyError
      ? { status: 503, body: { error: "AGENT_BUSY" } }
      : { status: 502, body: { error: "AGENT_FAILED" } };
  }
}
