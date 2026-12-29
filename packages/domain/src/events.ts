// Lógica pura del flujo por eventos: clasificación de errores, reintentos y pipeline.
// Sin imports: el worker (Deno) lo importa por ruta relativa.

export type ErrorClass = 'transient' | 'permanent'

export const ORDER_STEPS = ['invoice', 'email', 'shipment'] as const
export type OrderStep = (typeof ORDER_STEPS)[number]

export interface FailureContext {
  /** Veces que se ha entregado el mensaje (pgmq read_ct; 1 en la primera entrega). */
  readonly readCount: number
  readonly maxAttempts: number
  readonly errorClass: ErrorClass
}

export type FailureDecision =
  | { readonly action: 'retry'; readonly delaySeconds: number }
  | { readonly action: 'dead-letter'; readonly reason: 'PERMANENT_ERROR' | 'MAX_ATTEMPTS_EXCEEDED' }

const TRANSIENT_STATUSES: readonly number[] = [408, 425, 429]

/** 5xx y algunos 4xx (timeout, demasiado pronto, rate limit) merecen reintento; el resto no. */
export function classifyHttpStatus(status: number): ErrorClass {
  return status >= 500 || TRANSIENT_STATUSES.includes(status) ? 'transient' : 'permanent'
}

const DEFAULT_RETRY_BASE_SECONDS = 5
const DEFAULT_RETRY_CAP_SECONDS = 300

function positiveFinite(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** Backoff exponencial: base * 2^(intento-1), con tope. */
export function retryDelaySeconds(
  attempt: number,
  baseSeconds = DEFAULT_RETRY_BASE_SECONDS,
  capSeconds = DEFAULT_RETRY_CAP_SECONDS,
): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  const safeBase = positiveFinite(baseSeconds, DEFAULT_RETRY_BASE_SECONDS)
  const safeCap = positiveFinite(capSeconds, DEFAULT_RETRY_CAP_SECONDS)
  return Math.min(safeBase * 2 ** (safeAttempt - 1), safeCap)
}

export function decideOnFailure({ readCount, maxAttempts, errorClass }: FailureContext): FailureDecision {
  if (errorClass === 'permanent') return { action: 'dead-letter', reason: 'PERMANENT_ERROR' }
  if (!Number.isFinite(readCount) || !Number.isFinite(maxAttempts) || maxAttempts <= 0 || readCount >= maxAttempts) {
    return { action: 'dead-letter', reason: 'MAX_ATTEMPTS_EXCEEDED' }
  }
  return { action: 'retry', delaySeconds: retryDelaySeconds(readCount) }
}

/** Enviar correo real hay que pedirlo: sin `brevo` explícito, el worker solo lo registra. */
export function emailProvider(configured: string | undefined): 'brevo' | 'log' {
  return configured === 'brevo' ? 'brevo' : 'log'
}

/** Pasos del pedido aún por ejecutar, en orden del pipeline. */
export function pendingSteps(done: readonly OrderStep[]): OrderStep[] {
  return ORDER_STEPS.filter((step) => !done.includes(step))
}
