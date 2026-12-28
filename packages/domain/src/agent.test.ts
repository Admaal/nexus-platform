import { describe, expect, it } from 'vitest'
import { AGENT_LIMITS, agentQuota, chatQuota, chatTitle, checkAgentInput, decideProposalConfirmation, needsOperatorApproval } from './agent'

const user = (content: string) => ({ role: 'user' as const, content })
const assistant = (content: string) => ({ role: 'assistant' as const, content })

describe('checkAgentInput', () => {
  it('acepta un historial corto que acaba en un mensaje del usuario', () => {
    expect(checkAgentInput([user('hola'), assistant('¿en qué te ayudo?'), user('¿dónde está mi pedido?')])).toEqual({ ok: true })
  })

  it('rechaza un historial vacío', () => {
    expect(checkAgentInput([])).toEqual({ ok: false, reason: 'empty' })
  })

  it('acepta exactamente el máximo de mensajes y rechaza uno más', () => {
    const max = Array.from({ length: AGENT_LIMITS.maxMessages }, (_, i) => (i % 2 === 0 ? user('a') : assistant('b')))
    max[max.length - 1] = user('último')
    expect(checkAgentInput(max)).toEqual({ ok: true })
    expect(checkAgentInput([user('a'), ...max])).toEqual({ ok: false, reason: 'too-many' })
  })

  it('acepta mensajes del largo máximo y rechaza uno más largo', () => {
    expect(checkAgentInput([user('x'.repeat(AGENT_LIMITS.maxChars))])).toEqual({ ok: true })
    expect(checkAgentInput([assistant('x'.repeat(AGENT_LIMITS.maxChars + 1)), user('hola')])).toEqual({ ok: false, reason: 'too-long' })
  })

  it('rechaza que el último mensaje no sea del usuario', () => {
    expect(checkAgentInput([user('hola'), assistant('dime')])).toEqual({ ok: false, reason: 'last-not-user' })
  })

  it('rechaza un último mensaje en blanco', () => {
    expect(checkAgentInput([user('   ')])).toEqual({ ok: false, reason: 'blank' })
  })

  it('rechaza también mensajes previos en blanco en el historial', () => {
    expect(checkAgentInput([user('   '), assistant('hola'), user('ok')])).toEqual({ ok: false, reason: 'blank' })
    expect(checkAgentInput([user('hola'), assistant('\n\t '), user('ok')])).toEqual({ ok: false, reason: 'blank' })
  })
})

describe('decideProposalConfirmation', () => {
  const now = Date.parse('2026-12-14T10:00:00Z')
  const proposal = { userId: 'u1', status: 'proposed', expiresAt: '2026-12-14T10:10:00Z' }

  it('confirma una propuesta propia, pendiente y sin caducar', () => {
    expect(decideProposalConfirmation(proposal, now, 'u1')).toBe('confirm')
  })

  it('no deja confirmar la propuesta de otra persona, aunque esté pendiente', () => {
    expect(decideProposalConfirmation(proposal, now, 'u2')).toBe('not-owner')
    expect(decideProposalConfirmation({ ...proposal, status: 'confirmed' }, now, 'u2')).toBe('not-owner')
  })

  it('una propuesta ya decidida no se vuelve a ejecutar', () => {
    for (const status of ['confirmed', 'rejected', 'expired']) {
      expect(decideProposalConfirmation({ ...proposal, status }, now, 'u1')).toBe('already-decided')
    }
  })

  it('caduca justo en expiresAt', () => {
    expect(decideProposalConfirmation(proposal, Date.parse(proposal.expiresAt) - 1, 'u1')).toBe('confirm')
    expect(decideProposalConfirmation(proposal, Date.parse(proposal.expiresAt), 'u1')).toBe('expired')
  })

  it('caduca (fail-closed) si expiresAt es inválido o vacío, o si nowMs no es finito', () => {
    expect(decideProposalConfirmation({ ...proposal, expiresAt: '' }, now, 'u1')).toBe('expired')
    expect(decideProposalConfirmation({ ...proposal, expiresAt: 'no-es-fecha' }, now, 'u1')).toBe('expired')
    expect(decideProposalConfirmation(proposal, Number.NaN, 'u1')).toBe('expired')
    expect(decideProposalConfirmation(proposal, Number.POSITIVE_INFINITY, 'u1')).toBe('expired')
    expect(decideProposalConfirmation(proposal, Number.NEGATIVE_INFINITY, 'u1')).toBe('expired')
  })
})

const usage = { userTurns24h: 0, allTurnsToday: 0, ipTurns24h: 0, chatTurns: 0 }

describe('agentQuota', () => {
  it('deja pasar por debajo de todos los límites', () => {
    expect(agentQuota({
      userTurns24h: AGENT_LIMITS.turnsPerUser24h - 1,
      allTurnsToday: AGENT_LIMITS.turnsPerDay - 1,
      ipTurns24h: AGENT_LIMITS.turnsPerIp24h - 1,
      chatTurns: AGENT_LIMITS.turnsPerChat - 1,
    })).toBe('ok')
  })

  it('corta a la persona que ya gastó sus turnos', () => {
    expect(agentQuota({ ...usage, userTurns24h: AGENT_LIMITS.turnsPerUser24h })).toBe('rate-limited')
  })

  it('corta a la IP que ya gastó sus turnos, aunque cada sesión anónima tenga turnos', () => {
    expect(agentQuota({ ...usage, ipTurns24h: AGENT_LIMITS.turnsPerIp24h })).toBe('ip-limited')
  })

  it('un chat lleno pide empezar otro', () => {
    expect(agentQuota({ ...usage, chatTurns: AGENT_LIMITS.turnsPerChat })).toBe('chat-full')
  })

  it('el orden es tope global, IP, persona y chat', () => {
    const all = {
      userTurns24h: AGENT_LIMITS.turnsPerUser24h,
      allTurnsToday: AGENT_LIMITS.turnsPerDay,
      ipTurns24h: AGENT_LIMITS.turnsPerIp24h,
      chatTurns: AGENT_LIMITS.turnsPerChat,
    }
    expect(agentQuota(all)).toBe('daily-cap')
    expect(agentQuota({ ...all, allTurnsToday: 0 })).toBe('ip-limited')
    expect(agentQuota({ ...all, allTurnsToday: 0, ipTurns24h: 0 })).toBe('rate-limited')
    expect(agentQuota({ ...all, allTurnsToday: 0, ipTurns24h: 0, userTurns24h: 0 })).toBe('chat-full')
  })

  it('falla cerrado ante contadores NaN, infinitos o negativos', () => {
    expect(agentQuota({ ...usage, allTurnsToday: Number.NaN })).toBe('daily-cap')
    expect(agentQuota({ ...usage, allTurnsToday: -1 })).toBe('daily-cap')
    expect(agentQuota({ ...usage, ipTurns24h: Number.NaN })).toBe('ip-limited')
    expect(agentQuota({ ...usage, ipTurns24h: -1 })).toBe('ip-limited')
    expect(agentQuota({ ...usage, userTurns24h: Number.NaN })).toBe('rate-limited')
    expect(agentQuota({ ...usage, userTurns24h: -1 })).toBe('rate-limited')
    expect(agentQuota({ ...usage, chatTurns: Number.NaN })).toBe('chat-full')
    expect(agentQuota({ ...usage, chatTurns: -1 })).toBe('chat-full')
  })

  it('los límites son los del plan', () => {
    expect(AGENT_LIMITS).toEqual({
      maxMessages: 10,
      maxChars: 500,
      turnsPerUser24h: 20,
      turnsPerDay: 300,
      turnsPerIp24h: 40,
      turnsPerChat: 15,
      chatsPerUser24h: 5,
      chatsPerIp24h: 10,
      maxSteps: 4,
      proposalTtlMinutes: 15,
      retentionDays: 30,
      approvalThresholdMinor: 20000,
    })
  })
})

describe('chatQuota', () => {
  it('deja abrir chats por debajo de los límites', () => {
    expect(chatQuota({ userChats24h: AGENT_LIMITS.chatsPerUser24h - 1, ipChats24h: AGENT_LIMITS.chatsPerIp24h - 1 })).toBe('ok')
  })

  it('corta a la persona o a la IP que ya abrió demasiados chats o ante contadores no válidos', () => {
    expect(chatQuota({ userChats24h: AGENT_LIMITS.chatsPerUser24h, ipChats24h: 0 })).toBe('too-many-chats')
    expect(chatQuota({ userChats24h: 0, ipChats24h: AGENT_LIMITS.chatsPerIp24h })).toBe('too-many-chats')
    expect(chatQuota({ userChats24h: Number.NaN, ipChats24h: 0 })).toBe('too-many-chats')
    expect(chatQuota({ userChats24h: -1, ipChats24h: 0 })).toBe('too-many-chats')
    expect(chatQuota({ userChats24h: 0, ipChats24h: Number.NaN })).toBe('too-many-chats')
    expect(chatQuota({ userChats24h: 0, ipChats24h: -1 })).toBe('too-many-chats')
  })
})

describe('chatTitle', () => {
  it('usa el primer mensaje sin espacios de más', () => {
    expect(chatTitle('  ¿Dónde   está\n mi pedido?  ')).toBe('¿Dónde está mi pedido?')
  })

  it('recorta a 40 caracteres con puntos suspensivos', () => {
    const title = chatTitle('a'.repeat(41))
    expect(title).toBe('a'.repeat(39) + '…')
    expect(title).toHaveLength(40)
    expect(chatTitle('b'.repeat(40))).toBe('b'.repeat(40))
  })

  it('un mensaje vacío da un título genérico', () => {
    expect(chatTitle('   ')).toBe('Nuevo chat')
  })
})

describe('needsOperatorApproval', () => {
  it('pide un operador por encima del umbral de 200 € y falla cerrado ante importes no válidos', () => {
    expect(AGENT_LIMITS.approvalThresholdMinor).toBe(20000)
    expect(needsOperatorApproval(20000)).toBe(false)
    expect(needsOperatorApproval(20001)).toBe(true)
    expect(needsOperatorApproval(0)).toBe(false)
    expect(needsOperatorApproval(-1)).toBe(true)
    expect(needsOperatorApproval(1.5)).toBe(true)
    expect(needsOperatorApproval(Number.NaN)).toBe(true)
    expect(needsOperatorApproval(Number.POSITIVE_INFINITY)).toBe(true)
  })
})
