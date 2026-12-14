import { describe, expect, it } from 'vitest'
import { AGENT_LIMITS, agentQuota, checkAgentInput, decideProposalConfirmation } from './agent'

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
})

describe('agentQuota', () => {
  it('deja pasar por debajo de los límites', () => {
    expect(agentQuota({ userTurns24h: AGENT_LIMITS.turnsPerUser24h - 1, allTurnsToday: AGENT_LIMITS.turnsPerDay - 1 })).toBe('ok')
  })

  it('corta a la persona que ya gastó sus turnos', () => {
    expect(agentQuota({ userTurns24h: AGENT_LIMITS.turnsPerUser24h, allTurnsToday: 0 })).toBe('rate-limited')
  })

  it('el tope diario global manda aunque la persona tenga turnos', () => {
    expect(agentQuota({ userTurns24h: 0, allTurnsToday: AGENT_LIMITS.turnsPerDay })).toBe('daily-cap')
    expect(agentQuota({ userTurns24h: AGENT_LIMITS.turnsPerUser24h, allTurnsToday: AGENT_LIMITS.turnsPerDay })).toBe('daily-cap')
  })

  it('los límites son los del plan', () => {
    expect(AGENT_LIMITS).toEqual({
      maxMessages: 10,
      maxChars: 500,
      turnsPerUser24h: 20,
      turnsPerDay: 300,
      maxSteps: 4,
      proposalTtlMinutes: 15,
    })
  })
})
