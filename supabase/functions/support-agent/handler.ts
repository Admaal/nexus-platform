// Petición al agente sin E/S propia: valida, gasta un turno, ejecuta y audita.
// index.ts conecta Supabase y el modelo; aquí todo se inyecta para poder probarlo.

import { z } from "zod";
import { type AgentMessage, checkAgentInput } from "../../../packages/domain/src/agent.ts";
import { AgentBusyError, type AgentTurn, type ToolTrace } from "./agent.ts";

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

const bodySchema = z.object({
  chatId: z.string().uuid().optional(),
  captchaToken: z.string().min(1).max(2048).optional(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })),
});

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

export async function handleAgentRequest(rawBody: unknown, deps: HandlerDeps): Promise<HandlerResult> {
  if (!deps.enabled) {
    deps.log("error", "agent.disabled", { reason: "GOOGLE_GENERATIVE_AI_API_KEY (o AGENT_FAKE=true), TURNSTILE_SECRET_KEY y AGENT_IP_SALT" });
    return { status: 503, body: { error: "AGENT_DISABLED" } };
  }

  const parsed = bodySchema.safeParse(rawBody);
  if (!parsed.success) return { status: 400, body: { error: "INVALID_BODY" } };
  const messages = parsed.data.messages;
  const check = checkAgentInput(messages);
  if (!check.ok) return { status: 400, body: { error: "INVALID_MESSAGES", reason: check.reason } };

  // Sin IP no hay límite por conexión: mejor rechazar que meter a todos en un mismo cupo «desconocido».
  if (!deps.ip) {
    deps.log("warn", "agent.client_unknown");
    return { status: 400, body: { error: "CLIENT_UNKNOWN" } };
  }
  const ipHash = await hashIp(deps.ip, deps.ipSalt);
  let chatId = parsed.data.chatId;
  if (!chatId) {
    // Un chat nuevo exige Turnstile: así un bot no abre chats en bucle con sesiones anónimas.
    const token = parsed.data.captchaToken;
    if (!token) return { status: 400, body: { error: "CAPTCHA_REQUIRED" } };
    if (!(await deps.verifyCaptcha(token, deps.ip))) {
      deps.log("warn", "agent.captcha_failed");
      return { status: 403, body: { error: "CAPTCHA_FAILED" } };
    }
    const chat = await deps.startChat(ipHash);
    if (chat.decision !== "ok" || !chat.chatId) {
      deps.log("warn", "agent.quota", { decision: chat.decision });
      return { status: 429, body: { error: chat.decision } };
    }
    chatId = chat.chatId;
  }

  const quota = await deps.startTurn(chatId, ipHash);
  if (quota.decision !== "ok" || !quota.turnId) {
    deps.log("warn", "agent.quota", { decision: quota.decision });
    return { status: quota.decision === "chat-not-found" ? 409 : 429, body: { error: quota.decision } };
  }

  const started = deps.now();
  const userMessage = messages[messages.length - 1]?.content ?? "";
  try {
    return await runAndAudit(deps, messages, chatId, quota.turnId, userMessage, started);
  } finally {
    try {
      deps.afterResponse?.();
    } catch {
      // Las trazas son opcionales: nunca deciden la respuesta.
    }
  }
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
