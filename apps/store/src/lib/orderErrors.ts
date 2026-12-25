import { formatEurFromMinor } from "@nexus/domain";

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

const DEFAULT_ORDER_ERROR = "No se pudo completar la operación. Inténtalo de nuevo.";

export function orderErrorMessage(code: string): string {
  return (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined) ?? DEFAULT_ORDER_ERROR;
}

// Errores de la función support-agent (ADR 0013 y 0014).
const AGENT_ERRORS: Readonly<Record<string, string>> = {
  "rate-limited": "Has usado todos los mensajes del asistente por hoy. Vuelve mañana.",
  "daily-cap": "El asistente de la demo ha llegado a su límite diario. Vuelve mañana.",
  AGENT_DISABLED: "El asistente no está disponible ahora mismo.",
  AGENT_BUSY: "El asistente está muy solicitado ahora mismo. Inténtalo en un momento.",
  INVALID_MESSAGES: "El mensaje es demasiado largo o la conversación es demasiado larga. Empieza de nuevo.",
  "chat-full": "Este chat ha llegado a su límite. Empieza uno nuevo.",
  "chat-not-found": "Este chat ha caducado. Empieza uno nuevo.",
  "too-many-chats": "Has abierto demasiados chats hoy. Vuelve mañana.",
  "ip-limited": "Se han gastado los mensajes del asistente desde tu conexión por hoy. Vuelve mañana.",
  CAPTCHA_FAILED: "No hemos podido comprobar que no eres un bot. Inténtalo de nuevo.",
  CAPTCHA_REQUIRED: "No hemos podido comprobar que no eres un bot. Inténtalo de nuevo.",
  CLIENT_UNKNOWN: "No hemos podido identificar tu conexión. Inténtalo de nuevo.",
};

export function agentErrorMessage(code: string): string {
  return (Object.hasOwn(AGENT_ERRORS, code) ? AGENT_ERRORS[code] : undefined) ?? "El asistente no ha podido responder. Inténtalo de nuevo.";
}

const PROPOSAL_REFUSALS: Readonly<Record<string, string>> = {
  expired: "La propuesta ha caducado. Pídelo de nuevo.",
  "already-decided": "Esta propuesta ya se decidió.",
  "not-found": "No se encontró la propuesta.",
};

/** Resultado de confirm_agent_proposal para la tarjeta de la propuesta. */
export function proposalOutcome(decision: string, refundMinor: number): { state: "done" | "review" | "failed"; note: string } {
  if (decision === "awaiting-approval") {
    return { state: "review", note: `Un operador revisará el reembolso de ${formatEurFromMinor(refundMinor)}. Verás el resultado en tu pedido.` };
  }
  if (decision === "cancel-and-refund") return { state: "done", note: "Pedido cancelado. El reembolso ya está en marcha." };
  if (decision === "cancel-unpaid") return { state: "done", note: "Pedido cancelado." };
  const refusal = Object.hasOwn(PROPOSAL_REFUSALS, decision) ? PROPOSAL_REFUSALS[decision] : undefined;
  return { state: "failed", note: refusal ?? cancelRefusalMessage(decision) ?? "No se pudo cancelar." };
}
