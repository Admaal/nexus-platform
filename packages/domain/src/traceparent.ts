// Reglas puras de propagación W3C Trace Context (`traceparent`), sin dependencias ni E/S.
// Sin imports: las Edge Functions (Deno) lo importan por ruta relativa.

export interface ParsedTraceparent {
  readonly traceId: string
  readonly spanId: string
  readonly traceFlags: number
}

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/
const ZERO_TRACE = '00000000000000000000000000000000'
const ZERO_SPAN = '0000000000000000'

/** Parsea una cabecera W3C `traceparent` versión 00; devuelve null si no es válida. */
export function parseTraceparent(value: unknown): ParsedTraceparent | null {
  if (typeof value !== 'string' || !TRACEPARENT.test(value)) return null
  const traceId = value.slice(3, 35)
  const spanId = value.slice(36, 52)
  if (traceId === ZERO_TRACE || spanId === ZERO_SPAN) return null
  return { traceId, spanId, traceFlags: Number.parseInt(value.slice(53, 55), 16) }
}

/** Comprueba si una cadena es un `traceparent` W3C válido. */
export function isValidTraceparent(value: unknown): value is string {
  return parseTraceparent(value) !== null
}

/** Formatea un contexto de span a W3C `traceparent` canónico en minúsculas; null si es inválido. */
export function formatTraceparent(context: ParsedTraceparent): string | null {
  const flags = context.traceFlags.toString(16).padStart(2, '0')
  const candidate = `00-${context.traceId.toLowerCase()}-${context.spanId.toLowerCase()}-${flags}`
  return isValidTraceparent(candidate) ? candidate : null
}
