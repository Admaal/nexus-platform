// Códigos que devuelven place_order, request_order_processing, create-checkout y
// request_order_cancellation, en texto para la persona.
const MESSAGES: Readonly<Record<string, string>> = {
  TOO_MANY_LINES: "Un pedido admite como máximo 20 productos distintos.",
  DUPLICATE_PRODUCT: "Hay un producto repetido en el carrito. Vacíalo y vuelve a añadirlo.",
  INVALID_QUANTITY: "La cantidad de cada producto debe estar entre 1 y 100.",
  UNKNOWN_PRODUCT: "Un producto del carrito ya no está en el catálogo.",
  INVALID_NAME: "El nombre debe tener entre 2 y 80 caracteres.",
  INVALID_EMAIL: "Correo electrónico inválido.",
  INVALID_ADDRESS: "La dirección debe tener entre 5 y 200 caracteres.",
  RATE_LIMITED: "Has llegado al límite de pedidos de la demo. Inténtalo más tarde.",
  RETRY_TOO_SOON: "Espera un minuto antes de volver a reintentar.",
  RETRY_LIMIT: "Este pedido ya no admite más reintentos.",
  NOT_PAID: "Este pedido aún no está pagado.",
  ORDER_CANCELLED: "Este pedido está cancelado.",
};

/** Decisiones de request_order_cancellation que no cancelan nada. */
const CANCEL_REFUSALS: Readonly<Record<string, string>> = {
  "too-late": "El pedido ya se entregó: no se puede cancelar.",
  "already-cancelled": "Este pedido ya está cancelado.",
  "order-not-found": "No se encontró el pedido.",
  "not-cancellable": "Este pedido no se puede cancelar.",
};

/** null si la decisión cancela el pedido; si no, el motivo para la persona. */
export function cancelRefusalMessage(decision: string): string | null {
  if (decision === "cancel-and-refund" || decision === "cancel-unpaid") return null;
  return (Object.hasOwn(CANCEL_REFUSALS, decision) ? CANCEL_REFUSALS[decision] : undefined) ?? "Este pedido no se puede cancelar.";
}

export function orderErrorMessage(code: string): string {
  return (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined) ?? code;
}
