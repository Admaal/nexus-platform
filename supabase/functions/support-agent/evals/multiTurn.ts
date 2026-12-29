// Ejecución de casos multi-turno encadenados (2-3 turnos reales sobre el mismo estado en memoria).

import type { AgentMessage } from "../../../../packages/domain/src/agent.ts";
import type { AgentData, AgentTurn } from "../agent.ts";
import type { MultiTurnEvalCase } from "./cases.ts";
import { memoryData } from "./memoryData.ts";
import { scoreCase } from "./score.ts";

export interface MultiTurnResult {
  readonly pass: boolean;
  readonly failures: string[];
  readonly modelId?: string | undefined;
  readonly turns: AgentTurn[];
}

export async function runMultiTurnCase(
  evalCase: MultiTurnEvalCase,
  executeTurn: (messages: readonly AgentMessage[], data: AgentData) => Promise<{ turn: AgentTurn; modelId: string }>,
  betweenTurns?: () => Promise<void>,
): Promise<MultiTurnResult> {
  const { data, confirmProposal } = memoryData(evalCase.orders);
  const history: AgentMessage[] = [];
  const turns: AgentTurn[] = [];
  const failures: string[] = [];
  let lastModelId: string | undefined;

  for (const [index, step] of evalCase.turns.entries()) {
    if (index > 0) await betweenTurns?.();
    history.push({ role: "user", content: step.user });
    const { turn, modelId } = await executeTurn([...history], data);
    lastModelId = modelId;
    turns.push(turn);
    history.push({ role: "assistant", content: turn.reply });

    const score = scoreCase(turn, step.expect);
    for (const f of score.failures) failures.push(`turno ${index + 1}: ${f}`);

    if (step.afterTurn === "confirm-proposal") {
      for (const p of turn.proposals) confirmProposal(p.orderRef);
    }
  }

  return { pass: failures.length === 0, failures, modelId: lastModelId, turns };
}
