import { describe, expect, it } from 'vitest'
import { decideCancellation, isCancellable, paymentNeedsRefund, refundRoute } from './refunds'

describe('decideCancellation', () => {
  it('un pedido sin pagar se cancela sin reembolso', () => {
    expect(decideCancellation({ orderStatus: 'AWAITING_PAYMENT', shipmentStatus: 'PENDING' })).toBe('cancel-unpaid')
    expect(decideCancellation({ orderStatus: 'AWAITING_PAYMENT', shipmentStatus: undefined })).toBe('cancel-unpaid')
  })

  it('un pedido pagado con el envío sin entregar se cancela y se reembolsa', () => {
    for (const orderStatus of ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']) {
      for (const shipmentStatus of ['PENDING', 'IN_TRANSIT', 'FAILED', undefined]) {
        expect(decideCancellation({ orderStatus, shipmentStatus })).toBe('cancel-and-refund')
      }
    }
  })

  it('tras la entrega ya no se puede cancelar', () => {
    for (const orderStatus of ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']) {
      expect(decideCancellation({ orderStatus, shipmentStatus: 'DELIVERED' })).toBe('too-late')
    }
  })

  it('un pedido ya cancelado o reembolsado no se cancela otra vez', () => {
    for (const orderStatus of ['CANCELLED', 'REFUNDING', 'REFUNDED']) {
      expect(decideCancellation({ orderStatus, shipmentStatus: 'CANCELLED' })).toBe('already-cancelled')
      expect(decideCancellation({ orderStatus, shipmentStatus: 'DELIVERED' })).toBe('already-cancelled')
    }
  })

  it('un estado desconocido no se puede cancelar', () => {
    expect(decideCancellation({ orderStatus: 'SOMETHING', shipmentStatus: 'PENDING' })).toBe('not-cancellable')
  })
})

describe('isCancellable', () => {
  it('solo ofrece cancelar cuando la regla lo permite', () => {
    expect(isCancellable({ orderStatus: 'AWAITING_PAYMENT', shipmentStatus: undefined })).toBe(true)
    expect(isCancellable({ orderStatus: 'COMPLETED', shipmentStatus: 'IN_TRANSIT' })).toBe(true)
    expect(isCancellable({ orderStatus: 'COMPLETED', shipmentStatus: 'DELIVERED' })).toBe(false)
    expect(isCancellable({ orderStatus: 'REFUNDED', shipmentStatus: 'CANCELLED' })).toBe(false)
    expect(isCancellable({ orderStatus: 'SOMETHING', shipmentStatus: undefined })).toBe(false)
  })
})

describe('paymentNeedsRefund', () => {
  it('todo cobro que no marca un pedido como pagado se reembolsa', () => {
    expect(paymentNeedsRefund('not-payable')).toBe(true)
    expect(paymentNeedsRefund('amount-mismatch')).toBe(true)
    expect(paymentNeedsRefund('currency-mismatch')).toBe(true)
    expect(paymentNeedsRefund('already-paid')).toBe(true)
  })

  it('el cobro que paga el pedido y el reenvío del mismo evento no se reembolsan', () => {
    expect(paymentNeedsRefund('mark-paid')).toBe(false)
    expect(paymentNeedsRefund('duplicate')).toBe(false)
  })

  it('una decisión desconocida en tiempo de ejecución falla cerrado y no reembolsa', () => {
    expect(paymentNeedsRefund('desconocido' as never)).toBe(false)
  })
})

describe('refundRoute', () => {
  it('un cobro de Stripe se devuelve por Stripe si el worker tiene clave de test', () => {
    expect(refundRoute({ paymentProvider: 'stripe', configured: 'stripe' })).toBe('stripe')
  })

  it('un cobro de Stripe sin clave en el worker es un error de configuración, no un reembolso falso', () => {
    expect(refundRoute({ paymentProvider: 'stripe', configured: 'fake' })).toBe('misconfigured')
    expect(refundRoute({ paymentProvider: 'stripe', configured: 'disabled' })).toBe('misconfigured')
  })

  it('un cobro falso no movió dinero: se cierra sin llamar a nadie', () => {
    expect(refundRoute({ paymentProvider: 'fake', configured: 'fake' })).toBe('fake')
    expect(refundRoute({ paymentProvider: 'fake', configured: 'stripe' })).toBe('fake')
    expect(refundRoute({ paymentProvider: 'fake', configured: 'disabled' })).toBe('fake')
  })

  it('un proveedor desconocido no se reembolsa a ciegas', () => {
    expect(refundRoute({ paymentProvider: 'paypal', configured: 'stripe' })).toBe('misconfigured')
  })
})
