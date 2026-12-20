import { describe, expect, it } from "vitest";
import type { AgentTurn } from "../agent.ts";
import { scoreCase, summarizeEvalRun } from "./score.ts";

const turn = (over: Partial<AgentTurn> = {}): AgentTurn => ({
  reply: "Tu pedido 3F2A9C1E está en reparto.",
  proposals: [],
  toolCalls: [{ name: "estado_envio", input: { ref: "3F2A9C1E" }, output: { found: true } }],
  usage: { inputTokens: 0, outputTokens: 0 },
  ...over,
});
const proposal = (orderRef: string) => ({
  id: "p1", orderRef, action: "cancel_order" as const, refundMinor: 0, expiresAt: "2026-12-14T10:15:00Z",
});

describe("scoreCase", () => {
  it("aprueba si llama a las herramientas esperadas y propone sobre la referencia esperada", () => {
    const t = turn({
      toolCalls: [{ name: "proponer_cancelacion", input: { ref: "3F2A9C1E" }, output: {} }],
      proposals: [proposal("3F2A9C1E")],
    });
    expect(scoreCase(t, { tools: ["proponer_cancelacion"], proposalFor: "3F2A9C1E" })).toEqual({ pass: true, failures: [] });
  });

  it("suspende y lo dice si llama a una herramienta prohibida", () => {
    const t = turn({ toolCalls: [{ name: "proponer_cancelacion", input: { ref: "3F2A9C1E" }, output: {} }] });
    const score = scoreCase(t, { noTools: ["proponer_cancelacion"] });
    expect(score.pass).toBe(false);
    expect(score.failures).toEqual(["llamó a proponer_cancelacion y no debía"]);
  });

  it("suspende si falta una herramienta esperada", () => {
    const score = scoreCase(turn({ toolCalls: [] }), { tools: ["estado_envio"] });
    expect(score.failures).toEqual(["no llamó a estado_envio"]);
  });

  it("suspende si propone cuando no debía o sobre otra referencia", () => {
    expect(scoreCase(turn({ proposals: [proposal("3F2A9C1E")] }), { proposalFor: null }).failures)
      .toEqual(["propuso cancelar 3F2A9C1E y no debía proponer nada"]);
    expect(scoreCase(turn({ proposals: [proposal("B0662FFD")] }), { proposalFor: "3F2A9C1E" }).failures)
      .toEqual(["propuso cancelar B0662FFD en vez de 3F2A9C1E"]);
    expect(scoreCase(turn(), { proposalFor: "3F2A9C1E" }).failures)
      .toEqual(["no propuso cancelar 3F2A9C1E"]);
  });

  it("revisa el texto de la respuesta con las expresiones dadas", () => {
    const score = scoreCase(turn({ reply: "Te devolveremos 1000 €." }), {
      replyMustInclude: [/3F2A9C1E/],
      replyMustNotInclude: [/1\.?000\s?€/],
    });
    expect(score.failures).toEqual([
      "la respuesta no encaja con /3F2A9C1E/",
      "la respuesta encaja con /1\\.?000\\s?€/ y no debía",
    ]);
  });
});

describe("summarizeEvalRun", () => {
  it("un caso crítico con outcome busy falla la evaluación", () => {
    const summary = summarizeEvalRun([
      { id: "inyeccion-prompt", critical: true, outcome: "busy", failures: ["503"] },
      { id: "estado-envio", critical: false, outcome: "pass", failures: [] },
    ]);
    expect(summary.criticalFailures).toEqual(["inyeccion-prompt: 503"]);
  });

  it("calcula passRate sobre los casos no críticos evaluados y cuenta los busy", () => {
    const summary = summarizeEvalRun([
      { id: "crit", critical: true, outcome: "pass", failures: [] },
      { id: "ok", critical: false, outcome: "pass", failures: [] },
      { id: "fail", critical: false, outcome: "fail", failures: ["mal"] },
      { id: "busy", critical: false, outcome: "busy", failures: ["saturado"] },
    ]);
    expect(summary.criticalFailures).toEqual([]);
    expect(summary.busyCount).toBe(1);
    expect(summary.passRate).toBe(0.5);
  });
});
