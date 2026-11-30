import { describe, expect, it } from 'vitest'
import { ORDER_LIMITS } from './limits'

describe('límites del pedido (espejo de place_order)', () => {
  it('fija los mismos números que valida el servidor', () => {
    expect(ORDER_LIMITS).toEqual({
      maxLines: 20,
      name: { min: 2, max: 80 },
      email: { max: 254 },
      address: { min: 5, max: 200 },
    })
  })
})
