// Validación pura de identificadores UUID (sin imports: importable también desde Deno).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Comprueba si un valor es una cadena con formato UUID estándar (8-4-4-4-12 hex). */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}
