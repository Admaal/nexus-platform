import { describe, expect, it } from 'vitest'
import { formatEurFromMinor } from './money'

describe('formatEurFromMinor', () => {
  it('formatea céntimos en euros con formato español', () => {
    expect(formatEurFromMinor(0)).toMatch(/^0,00\s€$/)
    expect(formatEurFromMinor(1999)).toMatch(/^19,99\s€$/)
    expect(formatEurFromMinor(34999)).toMatch(/^349,99\s€$/)
  })

  it('rechaza importes no finitos', () => {
    expect(() => formatEurFromMinor(Number.NaN)).toThrow('INVALID_AMOUNT')
    expect(() => formatEurFromMinor(Number.POSITIVE_INFINITY)).toThrow('INVALID_AMOUNT')
  })
})
