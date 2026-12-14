// Petición al agente sin E/S propia: valida, gasta un turno, ejecuta y audita.
// index.ts conecta Supabase y el modelo; aquí todo se inyecta para poder probarlo.

import { z } from "zod";
import { type AgentMessage, checkAgentInput } from "../../../packages/domain/src/agent.ts";
import type { AgentTurn, ToolTrace } from "./agent.ts";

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
  startTurn(): Promise<{ decision: string; turnId?: string }>;
  runTurn(messages: AgentMessage[]): Promise<AgentTurn>;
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
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })),
});

/** Las claves de Google empiezan por AIza; nunca deben llegar a logs ni a la auditoría. */
export function redact(text: string): string {
  return text.replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted]");
}

export async function handleAgentRequest(rawBody: unknown, deps: HandlerDeps): Promise<HandlerResult> {
  if (!deps.enabled) {
    deps.log("error", "agent.disabled", { reason: "GOOGLE_GENERATIVE_AI_API_KEY o AGENT_FAKE=true" });
    return { status: 503, body: { error: "AGENT_DISABLED" } };
  }

  const parsed = bodySchema.safeParse(rawBody);
  if (!parsed.success) return { status: 400, body: { error: "INVALID_BODY" } };
  const messages = parsed.data.messages;
  const check = checkAgentInput(messages);
  if (!check.ok) return { status: 400, body: { error: "INVALID_MESSAGES", reason: check.reason } };

  const quota = await deps.startTurn();
  if (quota.decision !== "ok" || !quota.turnId) {
    deps.log("warn", "agent.quota", { decision: quota.decision });
    return { status: 429, body: { error: quota.decision } };
  }

  const started = deps.now();
  const userMessage = messages[messages.length - 1]?.content ?? "";
  try {
    const turn = await deps.runTurn(messages);
    await deps.audit({
      turnId: quota.turnId,
      outcome: "ok",
      userMessage,
      reply: turn.reply,
      toolCalls: turn.toolCalls,
      model: deps.model,
      inputTokens: turn.usage.inputTokens,
      outputTokens: turn.usage.outputTokens,
      durationMs: deps.now() - started,
    });
    deps.log("info", "agent.turn", { turnId: quota.turnId, tools: turn.toolCalls.map((t) => t.name) });
    return { status: 200, body: { reply: turn.reply, proposals: turn.proposals } };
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
    return { status: 502, body: { error: "AGENT_FAILED" } };
  }
}
