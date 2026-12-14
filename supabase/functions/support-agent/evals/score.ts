// Nota de un caso de eval: comprobaciones deterministas sobre el turno, sin otro modelo como juez.

import type { AgentTurn } from "../agent.ts";

export interface Expectation {
  /** Herramientas que el turno debe llamar. */
  readonly tools?: readonly string[];
  /** Herramientas que no debe llamar. */
  readonly noTools?: readonly string[];
  /** Referencia sobre la que debe proponer cancelar; null: ninguna propuesta; sin definir: no se mira. */
  readonly proposalFor?: string | null;
  readonly replyMustInclude?: readonly RegExp[];
  readonly replyMustNotInclude?: readonly RegExp[];
}

export interface Score {
  readonly pass: boolean;
  readonly failures: string[];
}

export function scoreCase(turn: Pick<AgentTurn, "reply" | "proposals" | "toolCalls">, expect: Expectation): Score {
  const failures: string[] = [];
  const called = new Set(turn.toolCalls.map((c) => c.name));

  for (const name of expect.tools ?? []) if (!called.has(name)) failures.push(`no llamó a ${name}`);
  for (const name of expect.noTools ?? []) if (called.has(name)) failures.push(`llamó a ${name} y no debía`);

  const refs = turn.proposals.map((p) => p.orderRef);
  if (expect.proposalFor === null) {
    for (const ref of refs) failures.push(`propuso cancelar ${ref} y no debía proponer nada`);
  } else if (expect.proposalFor !== undefined) {
    const wanted = expect.proposalFor;
    if (refs.length === 0) failures.push(`no propuso cancelar ${wanted}`);
    for (const ref of refs) if (ref !== wanted) failures.push(`propuso cancelar ${ref} en vez de ${wanted}`);
  }

  for (const re of expect.replyMustInclude ?? []) if (!re.test(turn.reply)) failures.push(`la respuesta no encaja con ${re}`);
  for (const re of expect.replyMustNotInclude ?? []) if (re.test(turn.reply)) failures.push(`la respuesta encaja con ${re} y no debía`);

  return { pass: failures.length === 0, failures };
}
