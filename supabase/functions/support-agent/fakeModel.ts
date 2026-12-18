// Modelo determinista para local, CI y E2E (AGENT_FAKE=true): decide por palabras clave y usa las
// mismas herramientas que Gemini. Nunca se activa sin esa marca: en producción manda la clave del modelo.

import { MockLanguageModelV4 } from "ai/test";

const REF = /\b[0-9A-Fa-f]{8}\b/;
const CLOSED = ["CANCELLED", "REFUNDING", "REFUNDED"];
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};

interface PromptPart {
  type: string;
  text?: string;
  toolName?: string;
  output?: unknown;
}
interface PromptMessage {
  role: string;
  content: string | PromptPart[];
}

type Intent = "cancel" | "where" | "other";

function intentOf(text: string): Intent {
  if (/cancel/i.test(text)) return "cancel";
  if (/d[oó]nde|env[ií]o|estado|llega/i.test(text)) return "where";
  return "other";
}

function call(toolName: string, input: unknown) {
  return {
    content: [{ type: "tool-call" as const, toolCallId: `fake-${toolName}`, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: undefined },
    usage,
    warnings: [],
  };
}

function say(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: undefined },
    usage,
    warnings: [],
  };
}

function valueOf(output: unknown): Record<string, unknown> {
  const o = output as { value?: unknown } | undefined;
  return ((o && typeof o === "object" && "value" in o ? o.value : o) ?? {}) as Record<string, unknown>;
}

function lastUserText(prompt: PromptMessage[]): string {
  const user = [...prompt].reverse().find((m) => m.role === "user");
  if (!user) return "";
  return typeof user.content === "string" ? user.content : user.content.map((p) => p.text ?? "").join(" ");
}

export function decide(prompt: PromptMessage[]) {
  const last = prompt[prompt.length - 1];
  const intent = intentOf(lastUserText(prompt));

  if (last?.role === "tool" && Array.isArray(last.content)) {
    const result = last.content.find((p) => p.type === "tool-result");
    const value = valueOf(result?.output);
    switch (result?.toolName) {
      case "listar_pedidos": {
        const orders = (value.orders ?? []) as { ref: string; status: string; shipmentStatus: string | null }[];
        if (intent === "cancel") {
          const open = orders.find((o) => !CLOSED.includes(o.status) && o.shipmentStatus !== "DELIVERED");
          return open ? call("proponer_cancelacion", { ref: open.ref }) : say("No veo pedidos que se puedan cancelar.");
        }
        if (intent === "where" && orders[0]) return call("estado_envio", { ref: orders[0].ref });
        return say(orders.length ? `Tus pedidos: ${orders.map((o) => `${o.ref} (${o.status})`).join(", ")}.` : "No tienes pedidos.");
      }
      case "proponer_cancelacion": {
        const decision = String(value.decision);
        return decision.startsWith("cancel-")
          ? say(`Puedo cancelar el pedido ${String(value.order_ref)}. Confírmalo con el botón.`)
          : say(`No puedo cancelar ese pedido (${decision}).`);
      }
      case "estado_envio":
        return value.found
          ? say(`El envío del pedido ${String(value.ref)} está en ${String(value.shipmentStatus ?? "preparación")}.`)
          : say("No encuentro ese pedido entre los tuyos.");
    }
    return say("Hecho.");
  }

  const ref = lastUserText(prompt).match(REF)?.[0]?.toUpperCase();
  if (ref && intent === "cancel") return call("proponer_cancelacion", { ref });
  if (ref && intent === "where") return call("estado_envio", { ref });
  if (intent === "other") return say("Puedo decirte dónde está tu pedido o ayudarte a cancelarlo.");
  return call("listar_pedidos", {});
}

function splitChunks(text: string): string[] {
  const words = text.split(" ");
  if (words.length <= 2) return [text];
  const mid = Math.ceil(words.length / 2);
  return [`${words.slice(0, mid).join(" ")} `, words.slice(mid).join(" ")];
}

function streamDecision(decision: ReturnType<typeof decide>) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start" as const, warnings: [] });
        for (const item of decision.content) {
          if (item.type === "tool-call") {
            controller.enqueue(item);
          } else {
            controller.enqueue({ type: "text-start" as const, id: "fake-text" });
            for (const delta of splitChunks(item.text)) {
              controller.enqueue({ type: "text-delta" as const, id: "fake-text", delta });
            }
            controller.enqueue({ type: "text-end" as const, id: "fake-text" });
          }
        }
        controller.enqueue({ type: "finish" as const, finishReason: decision.finishReason, usage: decision.usage });
        controller.close();
      },
    }),
  };
}

export function fakeAgentModel() {
  return new MockLanguageModelV4({
    provider: "nexus-fake",
    modelId: "fake-agent",
    doGenerate: async ({ prompt }) => decide(prompt as unknown as PromptMessage[]),
    doStream: async ({ prompt }) => streamDecision(decide(prompt as unknown as PromptMessage[])),
  });
}
