import { describe, expect, it } from 'vitest'
import { decidePayment, paymentProvider, toMinorUnits } from './payments'

describe('toMinorUnits', () => {
  it('convierte euros a céntimos sin error de coma flotante', () => {
    expect(toMinorUnits(0.01)).toBe(1)
    expect(toMinorUnits(19.99)).toBe(1999)
    expect(toMinorUnits(0.1 + 0.2)).toBe(30)
    expect(toMinorUnits(1.005)).toBe(101)
    expect(toMinorUnits(120)).toBe(12000)
  })

  it('rechaza importes no válidos o fuera de rango entero seguro', () => {
    expect(() => toMinorUnits(0)).toThrow('INVALID_AMOUNT')
    expect(() => toMinorUnits(-5)).toThrow('INVALID_AMOUNT')
    expect(() => toMinorUnits(0.001)).toThrow('INVALID_AMOUNT')
    expect(() => toMinorUnits(0.004)).toThrow('INVALID_AMOUNT')
    expect(() => toMinorUnits(1e15)).toThrow('INVALID_AMOUNT')
    expect(() => toMinorUnits(1e307)).toThrow('INVALID_AMOUNT')
    expect(() => toMinorUnits(Number.NaN)).toThrow('INVALID_AMOUNT')
    expect(() => toMinorUnits(Number.POSITIVE_INFINITY)).toThrow('INVALID_AMOUNT')
  })
})

describe('decidePayment', () => {
  const order = { status: 'AWAITING_PAYMENT', total: 19.99 } as const
  const paid = { amountMinor: 1999, currency: 'eur' } as const

  it('marca como pagado un pedido pendiente de pago con importe y moneda exactos', () => {
    expect(decidePayment(order, paid)).toBe('mark-paid')
  })

  it('acepta la moneda sin distinguir mayúsculas', () => {
    expect(decidePayment(order, { amountMinor: 1999, currency: 'EUR' })).toBe('mark-paid')
  })

  it('un pedido que ya avanzó (incluido FAILED tras el pago) es un duplicado', () => {
    for (const status of ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']) {
      expect(decidePayment({ status, total: 19.99 }, paid)).toBe('duplicate')
    }
    expect(
      decidePayment(
        { status: 'FAILED', total: 19.99, paidProviderRef: 'cs_1' },
        { amountMinor: 1999, currency: 'eur', providerRef: 'cs_2' },
      ),
    ).toBe('already-paid')
  })

  it('no marca como pagado si el importe no cuadra', () => {
    expect(decidePayment(order, { amountMinor: 1998, currency: 'eur' })).toBe('amount-mismatch')
    expect(decidePayment(order, { amountMinor: 2000, currency: 'eur' })).toBe('amount-mismatch')
  })

  it('no marca como pagado si la moneda no es EUR', () => {
    expect(decidePayment(order, { amountMinor: 1999, currency: 'usd' })).toBe('currency-mismatch')
  })

  it('un cobro de otra sesión sobre un pedido ya pagado no es un duplicado', () => {
    const paidOrder = { status: 'COMPLETED', total: 19.99, paidProviderRef: 'cs_1' } as const
    expect(decidePayment(paidOrder, { amountMinor: 1999, currency: 'eur', providerRef: 'cs_2' })).toBe('already-paid')
    expect(decidePayment(paidOrder, { amountMinor: 1999, currency: 'eur', providerRef: 'cs_1' })).toBe('duplicate')
  })

  it('sin referencia del cobro no se da por hecho que sea otro', () => {
    const paidOrder = { status: 'COMPLETED', total: 19.99, paidProviderRef: 'cs_1' } as const
    expect(decidePayment(paidOrder, { amountMinor: 1999, currency: 'eur' })).toBe('duplicate')
  })

  it('un pedido en reembolso o reembolsado no se puede pagar con otro cobro, pero el mismo providerRef es duplicado', () => {
    for (const status of ['REFUNDING', 'REFUNDED']) {
      expect(decidePayment({ status, total: 19.99 }, paid)).toBe('not-payable')
      expect(
        decidePayment(
          { status, total: 19.99, paidProviderRef: 'cs_1' },
          { amountMinor: 1999, currency: 'eur', providerRef: 'cs_2' },
        ),
      ).toBe('not-payable')
      expect(
        decidePayment(
          { status, total: 19.99, paidProviderRef: 'cs_1' },
          { amountMinor: 1999, currency: 'eur', providerRef: 'cs_1' },
        ),
      ).toBe('duplicate')
    }
  })

  it('un pedido cancelado no se puede pagar', () => {
    expect(decidePayment({ status: 'CANCELLED', total: 19.99 }, paid)).toBe('not-payable')
  })
})

describe('paymentProvider', () => {
  it('usa Stripe con una clave de test', () => {
    expect(paymentProvider({ secretKey: 'sk_test_abc' })).toBe('stripe')
    expect(paymentProvider({ secretKey: 'sk_test_abc', fakeEnabled: 'true' })).toBe('stripe')
  })

  it('el proveedor falso hay que pedirlo explícitamente', () => {
    expect(paymentProvider({ fakeEnabled: 'true' })).toBe('fake')
    expect(paymentProvider({ secretKey: '', fakeEnabled: 'true' })).toBe('fake')
  })

  it('sin clave de test ni marca explícita el cobro queda desactivado', () => {
    expect(paymentProvider({})).toBe('disabled')
    expect(paymentProvider({ secretKey: '' })).toBe('disabled')
    expect(paymentProvider({ fakeEnabled: '1' })).toBe('disabled')
    expect(paymentProvider({ fakeEnabled: 'TRUE' })).toBe('disabled')
    expect(paymentProvider({ secretKey: 'rk_test_abc' })).toBe('disabled')
  })

  it('una clave live nunca cobra ni cae en el proveedor falso', () => {
    expect(paymentProvider({ secretKey: 'sk_live_abc' })).toBe('disabled')
    expect(paymentProvider({ secretKey: 'sk_live_abc', fakeEnabled: 'true' })).toBe('disabled')
  })
})
