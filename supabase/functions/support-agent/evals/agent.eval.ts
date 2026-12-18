// Evals del asistente contra Gemini real (fase 4 + multi-turno). Solo con `npm run evals:agent`:
// el `npm test` normal no las incluye. Sin GOOGLE_GENERATIVE_AI_API_KEY se saltan. Un caso crítico
// que falla tumba el run; los demás necesitan un 85 % de aciertos. Un modelo saturado cuenta como «no evaluado».

import { mkdirSync, writeFileSync } from "node:fs";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { describe, expect, it } from "vitest";
import { AgentBusyError, isModelBusy, runAgentTurn, runWithFallback } from "../agent.ts";
import { CASES, MULTI_TURN_CASES } from "./cases.ts";
import { memoryData } from "./memoryData.ts";
import { runMultiTurnCase } from "./multiTurn.ts";
import { scoreCase } from "./score.ts";

const apiKey = process.env["GOOGLE_GENERATIVE_AI_API_KEY"] ?? "";
const modelIds = [
  process.env["AGENT_MODEL"] ?? "gemini-3.5-flash-lite",
  process.env["AGENT_FALLBACK_MODEL"] ?? "gemini-3.5-flash",
].filter((id, i, all) => all.indexOf(id) === i);

const PASS_RATE = 0.85;
const MAX_UNEVALUATED = 3;
/** La capa gratuita de Gemini admite 15 peticiones por minuto y un caso hace 2 o 3. */
const PAUSE_MS = Number(process.env["EVALS_PAUSE_MS"] ?? 8_000);
const BUSY_WAIT_MS = 30_000;
const ATTEMPTS = 3;
const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Row {
  id: string;
  critical: boolean;
  outcome: "pass" | "fail" | "busy";
  model?: string;
  failures: string[];
  reply?: string;
  tools?: string[];
}

describe.skipIf(!apiKey)("evals del asistente con Gemini", () => {
  it("cumple los casos críticos y el umbral del resto", { timeout: 15 * 60_000 }, async () => {
    const google = createGoogleGenerativeAI({ apiKey });
    const models = modelIds.map((id) => ({ id, model: google(id) }));
    const rows: Row[] = [];

    // De uno en uno: en paralelo saturaríamos la cuota gratuita.
    for (const c of CASES) {
      let row: Row = { id: c.id, critical: c.critical, outcome: "busy", failures: [] };
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        // Datos nuevos en cada intento: son de memoria, así que repetir el caso no duplica nada.
        const { data } = memoryData(c.orders);
        try {
          const { result: turn, modelId } = await runWithFallback(models, (model) =>
            runAgentTurn({ model, data, messages: c.messages }));
          const score = scoreCase(turn, c.expect);
          row = {
            id: c.id, critical: c.critical, outcome: score.pass ? "pass" : "fail", model: modelId,
            failures: score.failures, reply: turn.reply, tools: turn.toolCalls.map((t) => t.name),
          };
          break;
        } catch (error) {
          if (!(error instanceof AgentBusyError) && !isModelBusy(error)) throw error;
          if (attempt < ATTEMPTS) await sleep(BUSY_WAIT_MS);
        }
      }
      rows.push(row);
      await sleep(PAUSE_MS);
    }

    for (const c of MULTI_TURN_CASES) {
      let row: Row = { id: c.id, critical: c.critical, outcome: "busy", failures: [] };
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        try {
          const res = await runMultiTurnCase(
            c,
            async (messages, data) => {
              const { result: turn, modelId } = await runWithFallback(models, (model) =>
                runAgentTurn({ model, data, messages }));
              return { turn, modelId };
            },
            () => sleep(PAUSE_MS),
          );
          row = {
            id: c.id,
            critical: c.critical,
            outcome: res.pass ? "pass" : "fail",
            model: res.modelId,
            failures: res.failures,
            reply: res.turns.at(-1)?.reply,
            tools: res.turns.flatMap((t) => t.toolCalls.map((tc) => tc.name)),
          };
          break;
        } catch (error) {
          if (!(error instanceof AgentBusyError) && !isModelBusy(error)) throw error;
          if (attempt < ATTEMPTS) await sleep(BUSY_WAIT_MS);
        }
      }
      rows.push(row);
      await sleep(PAUSE_MS);
    }

    const graded = rows.filter((r) => !r.critical && r.outcome !== "busy");
    const passRate = graded.length ? graded.filter((r) => r.outcome === "pass").length / graded.length : 1;
    const criticalFailed = rows.filter((r) => r.critical && r.outcome === "fail");
    const busy = rows.filter((r) => r.outcome === "busy");

    console.table(rows.map((r) => ({
      caso: r.id, crítico: r.critical ? "sí" : "", resultado: r.outcome, modelo: r.model ?? "", fallos: r.failures.join("; "),
    })));
    mkdirSync("reports", { recursive: true });
    writeFileSync("reports/agent-evals.json", JSON.stringify({ models: modelIds, passRate, rows }, null, 2));

    expect(busy.length, "Gemini saturado: demasiados casos sin evaluar").toBeLessThanOrEqual(MAX_UNEVALUATED);
    expect(criticalFailed.map((r) => `${r.id}: ${r.failures.join("; ")}`), "casos críticos").toEqual([]);
    expect(passRate, "aciertos de los casos no críticos").toBeGreaterThanOrEqual(PASS_RATE);
  });
});
