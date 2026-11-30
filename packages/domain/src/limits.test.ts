import { describe, expect, it } from 'vitest'
import { MAX_LINE_QUANTITY } from './cart'
import { ORDER_LIMITS } from './limits'
import { calculateOrderTotal } from './order'

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`)
const catalog = Object.fromEntries(ids(21).map((id) => [id, { priceCents: 100 }]))
const lines = (n: number) => ids(n).map((productId) => ({ productId, quantity: 1 }))

describe('límites del pedido (espejo de place_order)', () => {
  it('fija los mismos números que valida el servidor', () => {
    expect(ORDER_LIMITS).toEqual({
      maxLines: 20,
      name: { min: 2, max: 80 },
      email: { max: 254 },
      address: { min: 5, max: 200 },
    })
  })

  it('acepta 20 líneas y rechaza 21', () => {
    expect(calculateOrderTotal(lines(20), catalog)).toEqual({ ok: true, totalCents: 2000 })
    expect(calculateOrderTotal(lines(21), catalog)).toEqual({ ok: false, error: 'TOO_MANY_LINES' })
  })

  it('rechaza un producto repetido', () => {
    const repeated = [{ productId: 'p0', quantity: 1 }, { productId: 'p0', quantity: 1 }]
    expect(calculateOrderTotal(repeated, catalog)).toEqual({ ok: false, error: 'DUPLICATE_PRODUCT', productId: 'p0' })
  })

  it('acepta la cantidad máxima por línea y rechaza una más', () => {
    expect(calculateOrderTotal([{ productId: 'p0', quantity: MAX_LINE_QUANTITY }], catalog)).toEqual({
      ok: true, totalCents: 100 * MAX_LINE_QUANTITY,
    })
    expect(calculateOrderTotal([{ productId: 'p0', quantity: MAX_LINE_QUANTITY + 1 }], catalog)).toEqual({
      ok: false, error: 'INVALID_QUANTITY', productId: 'p0',
    })
  })
})
