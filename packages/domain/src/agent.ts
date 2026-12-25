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
  /** Turnos por IP en 24 h: un bot puede crear muchas sesiones anónimas, pero no muchas IP. */
  turnsPerIp24h: 40,
  /** Turnos por chat: un asunto, una conversación corta. */
  turnsPerChat: 15,
  /** Chats nuevos por persona en 24 h; cada uno pasa por Turnstile. */
  chatsPerUser24h: 5,
  /** Chats nuevos por IP en 24 h. */
  chatsPerIp24h: 10,
  /** Pasos del bucle de herramientas por turno. */
  maxSteps: 4,
  /** Minutos que vive una propuesta sin confirmar. */
  proposalTtlMinutes: 15,
  /** Días que el servidor guarda chats, turnos auditados y propuestas. */
  retentionDays: 30,
  /** Céntimos por encima de los cuales un reembolso del asistente espera a un operador (ADR 0016). */
  approvalThresholdMinor: 20000,
} as const

/** Un reembolso pedido por el asistente por encima del umbral no sale sin la aprobación de un operador. */
export function needsOperatorApproval(refundMinor: number): boolean {
  return refundMinor > AGENT_LIMITS.approvalThresholdMinor
}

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
  if (messages.some((m) => m.content.trim() === '')) return { ok: false, reason: 'blank' }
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
  const expiresMs = Date.parse(proposal.expiresAt)
  if (Number.isNaN(expiresMs) || nowMs >= expiresMs) return 'expired'
  return 'confirm'
}

export interface AgentUsage {
  readonly userTurns24h: number
  readonly allTurnsToday: number
  readonly ipTurns24h: number
  readonly chatTurns: number
}

export type AgentQuota = 'ok' | 'daily-cap' | 'ip-limited' | 'rate-limited' | 'chat-full'

/** Antes de llamar al modelo: tope global, luego la IP, la persona y por último el chat. */
export function agentQuota({ userTurns24h, allTurnsToday, ipTurns24h, chatTurns }: AgentUsage): AgentQuota {
  if (allTurnsToday >= AGENT_LIMITS.turnsPerDay) return 'daily-cap'
  if (ipTurns24h >= AGENT_LIMITS.turnsPerIp24h) return 'ip-limited'
  if (userTurns24h >= AGENT_LIMITS.turnsPerUser24h) return 'rate-limited'
  if (chatTurns >= AGENT_LIMITS.turnsPerChat) return 'chat-full'
  return 'ok'
}

/** Abrir un chat (tras Turnstile): límite por persona y por IP. */
export function chatQuota({ userChats24h, ipChats24h }: { readonly userChats24h: number; readonly ipChats24h: number }): 'ok' | 'too-many-chats' {
  if (userChats24h >= AGENT_LIMITS.chatsPerUser24h || ipChats24h >= AGENT_LIMITS.chatsPerIp24h) return 'too-many-chats'
  return 'ok'
}

const TITLE_MAX = 40

/** Título de un chat en la lista: su primer mensaje, en una línea y como mucho 40 caracteres. */
export function chatTitle(firstMessage: string): string {
  const line = firstMessage.trim().replace(/\s+/g, ' ')
  if (line === '') return 'Nuevo chat'
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line
}
