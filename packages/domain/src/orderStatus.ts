// Estados canónicos de un pedido, compartidos entre tienda, flota y pruebas.

export const ORDER_STATUSES = [
  'AWAITING_PAYMENT',
  'PENDING',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'REFUNDING',
  'REFUNDED',
] as const

export type OrderStatus = (typeof ORDER_STATUSES)[number]

/** Comprueba si un valor es un estado válido del ciclo de vida de un pedido. */
export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === 'string' && (ORDER_STATUSES as readonly string[]).includes(value)
}
