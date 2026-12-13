// Reglas puras de la cancelación y el reembolso (ADR 0012).
// request_order_cancellation y confirm_order_payment (SQL) aplican las mismas reglas; pgTAP lo comprueba.
// Sin imports: el worker (Deno) lo importa por ruta relativa.

/** Estados de un pedido ya cobrado. */
const PAID_STATUSES: readonly string[] = ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']
const CANCELLED_STATUSES: readonly string[] = ['CANCELLED', 'REFUNDING', 'REFUNDED']

export type CancellationDecision =
  | 'cancel-unpaid'
  | 'cancel-and-refund'
  | 'too-late'
  | 'already-cancelled'
  | 'not-cancellable'

export interface CancellableOrder {
  readonly orderStatus: string
  /** Estado de shipments; undefined si aún no hay envío. */
  readonly shipmentStatus: string | undefined
}

/** El cliente puede cancelar hasta la entrega; si ya pagó, se le reembolsa todo. */
export function decideCancellation({ orderStatus, shipmentStatus }: CancellableOrder): CancellationDecision {
  if (CANCELLED_STATUSES.includes(orderStatus)) return 'already-cancelled'
  if (orderStatus === 'AWAITING_PAYMENT') return 'cancel-unpaid'
  if (!PAID_STATUSES.includes(orderStatus)) return 'not-cancellable'
  return shipmentStatus === 'DELIVERED' ? 'too-late' : 'cancel-and-refund'
}

/** Para la UI: ofrecer «Cancelar pedido» solo si la regla lo permite. */
export function isCancellable(order: CancellableOrder): boolean {
  const decision = decideCancellation(order)
  return decision === 'cancel-unpaid' || decision === 'cancel-and-refund'
}

/** Todo cobro que no marca un pedido como pagado se devuelve; el reenvío del mismo evento no es un cobro nuevo.
 *  decision: una PaymentDecision de payments.ts. */
export function paymentNeedsRefund(decision: string): boolean {
  return decision !== 'mark-paid' && decision !== 'duplicate'
}

export interface RefundRouteInput {
  /** payments.provider del cobro a devolver. */
  readonly paymentProvider: string
  /** paymentProvider(...) del worker: qué proveedor tiene configurado. */
  readonly configured: 'stripe' | 'fake' | 'disabled'
}

/**
 * Cómo devolver un cobro. Un cobro falso no movió dinero; uno de Stripe solo se devuelve por Stripe,
 * y si el worker no tiene clave es un error de configuración (DLQ), nunca un reembolso fingido.
 */
export function refundRoute({ paymentProvider, configured }: RefundRouteInput): 'stripe' | 'fake' | 'misconfigured' {
  if (paymentProvider === 'fake') return 'fake'
  if (paymentProvider === 'stripe' && configured === 'stripe') return 'stripe'
  return 'misconfigured'
}
