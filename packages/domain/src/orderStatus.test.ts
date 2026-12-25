import { describe, expect, it } from 'vitest'
import { ORDER_STATUSES, isOrderStatus } from './orderStatus'

describe('orderStatus', () => {
  it('contiene los 8 estados del ciclo de vida de un pedido', () => {
    expect(ORDER_STATUSES).toEqual([
      'AWAITING_PAYMENT',
      'PENDING',
      'PROCESSING',
      'COMPLETED',
      'FAILED',
      'CANCELLED',
      'REFUNDING',
      'REFUNDED',
    ])
  })

  it('valida estados válidos y rechaza valores desconocidos', () => {
    for (const status of ORDER_STATUSES) {
      expect(isOrderStatus(status)).toBe(true)
    }
    expect(isOrderStatus('UNKNOWN')).toBe(false)
    expect(isOrderStatus('')).toBe(false)
    expect(isOrderStatus(null)).toBe(false)
  })
})
