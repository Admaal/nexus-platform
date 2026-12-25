import { describe, expect, it } from 'vitest'
import { isUuid } from './uuid'

describe('isUuid', () => {
  it('acepta UUIDs válidos en minúsculas y mayúsculas', () => {
    expect(isUuid('00000000-0000-4000-8000-000000000001')).toBe(true)
    expect(isUuid('A1B2C3D4-E5F6-4789-ABCD-EF0123456789')).toBe(true)
  })

  it('rechaza cadenas vacías, textos arbitrarios, espacios y valores no string', () => {
    expect(isUuid('')).toBe(false)
    expect(isUuid('demo-truck-1')).toBe(false)
    expect(isUuid('00000000-0000-4000-8000-00000000000g')).toBe(false)
    expect(isUuid(' 00000000-0000-4000-8000-000000000001')).toBe(false)
    expect(isUuid('00000000-0000-4000-8000-000000000001 ')).toBe(false)
    expect(isUuid('00000000-0000-4000-8000-0000000000012')).toBe(false)
    expect(isUuid(null)).toBe(false)
    expect(isUuid(undefined)).toBe(false)
    expect(isUuid(123)).toBe(false)
  })
})
