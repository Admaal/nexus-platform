// Reglas puras del agente de postventa (ADR 0013): qué entra al modelo, cuánto se puede usar
// y cuándo una propuesta del agente se puede confirmar. El SQL aplica las mismas reglas; pgTAP lo comprueba.
// Sin imports: la Edge Function (Deno) lo importa por ruta relativa.

export const AGENT_LIMITS = {
  /** Mensajes de historial que manda la tienda por turno. */
  maxMessages: 10,
  /** Caracteres por mensaje. */
  maxChars: 500,
  /** Turnos por persona en 24 h. */
  turnsPerUser24h: 20,
  /** Turnos de todo el mundo en el día: protege la cuota gratuita del modelo. */
  turnsPerDay: 300,
  /** Pasos del bucle de herramientas por turno. */
  maxSteps: 4,
  /** Minutos que vive una propuesta sin confirmar. */
  proposalTtlMinutes: 15,
} as const

export interface AgentMessage {
  readonly role: 'user' | 'assistant'
  readonly content: string
}

export type AgentInputCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'empty' | 'too-many' | 'too-long' | 'last-not-user' | 'blank' }

/** El historial que manda la tienda: corto, acotado y terminado en una pregunta del usuario. */
export function checkAgentInput(messages: readonly AgentMessage[]): AgentInputCheck {
  const last = messages[messages.length - 1]
  if (!last) return { ok: false, reason: 'empty' }
  if (messages.length > AGENT_LIMITS.maxMessages) return { ok: false, reason: 'too-many' }
  if (messages.some((m) => m.content.length > AGENT_LIMITS.maxChars)) return { ok: false, reason: 'too-long' }
  if (last.role !== 'user') return { ok: false, reason: 'last-not-user' }
  if (last.content.trim() === '') return { ok: false, reason: 'blank' }
  return { ok: true }
}

export interface ProposalState {
  readonly userId: string
  /** proposed | confirmed | rejected | expired */
  readonly status: string
  /** ISO 8601. */
  readonly expiresAt: string
}

export type ProposalConfirmation = 'confirm' | 'not-owner' | 'already-decided' | 'expired'

/** Solo la persona dueña confirma, una vez y antes de que caduque. */
export function decideProposalConfirmation(
  proposal: ProposalState,
  nowMs: number,
  userId: string,
): ProposalConfirmation {
  if (proposal.userId !== userId) return 'not-owner'
  if (proposal.status !== 'proposed') return 'already-decided'
  if (nowMs >= Date.parse(proposal.expiresAt)) return 'expired'
  return 'confirm'
}

export interface AgentUsage {
  readonly userTurns24h: number
  readonly allTurnsToday: number
}

/** Antes de llamar al modelo: el tope global primero, luego el de la persona. */
export function agentQuota({ userTurns24h, allTurnsToday }: AgentUsage): 'ok' | 'rate-limited' | 'daily-cap' {
  if (allTurnsToday >= AGENT_LIMITS.turnsPerDay) return 'daily-cap'
  if (userTurns24h >= AGENT_LIMITS.turnsPerUser24h) return 'rate-limited'
  return 'ok'
}
