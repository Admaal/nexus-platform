// Reglas puras del cobro: conversión a céntimos, decisión ante un pago y proveedor.
// Sin imports: las Edge Functions (Deno) lo importan por ruta relativa.
// confirm_order_payment (SQL) aplica la misma decisión; pgTAP lo comprueba.

export const PAYMENT_CURRENCY = 'eur'

/** Estados del pedido desde los que ya se cobró: el mismo cobro es un duplicado y otro distinto sobra. */
const PAID_STATUSES: readonly string[] = ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']
const REFUND_STATUSES: readonly string[] = ['REFUNDING', 'REFUNDED']

export type PaymentDecision =
  | 'mark-paid'
  | 'duplicate'
  | 'already-paid'
  | 'amount-mismatch'
  | 'currency-mismatch'
  | 'not-payable'

export interface PayableOrder {
  readonly status: string
  /** Total en euros, tal como lo guarda orders.total. */
  readonly total: number
  /** provider_ref del cobro que pagó el pedido, si ya lo hay. */
  readonly paidProviderRef?: string | undefined
}

export interface ReceivedPayment {
  readonly amountMinor: number
  readonly currency: string
  /** Sesión de Checkout (o referencia del proveedor) de este cobro. */
  readonly providerRef?: string | undefined
}

/** Euros a céntimos. toFixed(6) absorbe el error binario (1.005 * 100 = 100.4999…). */
export function toMinorUnits(amount: number): number {
  const minor = Math.round(Number((amount * 100).toFixed(6)))
  if (!Number.isSafeInteger(minor) || minor <= 0) throw new Error('INVALID_AMOUNT')
  return minor
}

export function decidePayment(order: PayableOrder, payment: ReceivedPayment): PaymentDecision {
  if (PAID_STATUSES.includes(order.status)) {
    const otherCharge = payment.providerRef !== undefined && payment.providerRef !== order.paidProviderRef
    return otherCharge ? 'already-paid' : 'duplicate'
  }
  if (REFUND_STATUSES.includes(order.status)) {
    const sameCharge = payment.providerRef !== undefined && payment.providerRef === order.paidProviderRef
    return sameCharge ? 'duplicate' : 'not-payable'
  }
  if (order.status !== 'AWAITING_PAYMENT') return 'not-payable'
  if (payment.currency.toLowerCase() !== PAYMENT_CURRENCY) return 'currency-mismatch'
  if (payment.amountMinor !== toMinorUnits(order.total)) return 'amount-mismatch'
  return 'mark-paid'
}

export interface ProviderConfig {
  /** STRIPE_SECRET_KEY de las Edge Functions. */
  readonly secretKey?: string | undefined
  /** PAYMENTS_FAKE: solo 'true' activa el proveedor falso (local y CI). */
  readonly fakeEnabled?: string | undefined
}

/**
 * Stripe solo con clave de test; el proveedor falso solo si se pide con PAYMENTS_FAKE=true.
 * Cualquier otra cosa (sin configurar, clave live) desactiva el cobro: nunca se regala un pedido.
 */
export function paymentProvider({ secretKey, fakeEnabled }: ProviderConfig): 'stripe' | 'fake' | 'disabled' {
  if (secretKey?.startsWith('sk_live_')) return 'disabled'
  if (secretKey?.startsWith('sk_test_')) return 'stripe'
  return fakeEnabled === 'true' ? 'fake' : 'disabled'
}
