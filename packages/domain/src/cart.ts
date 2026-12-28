import { toMinorUnits } from './payments'

/** Cantidad máxima por línea: coincide con el límite que valida place_order en el servidor. */
export const MAX_LINE_QUANTITY = 100

interface Priced {
  readonly id: string
  readonly price: number
}

type Line<P extends Priced> = P & { quantity: number }

function isValidQuantity(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity >= 1
}

function assertQuantity(quantity: number): number {
  if (!isValidQuantity(quantity)) throw new Error('INVALID_QUANTITY')
  return quantity
}

export function addToCart<P extends Priced>(items: readonly Line<P>[], product: P): Line<P>[] {
  const existing = items.find((line) => line.id === product.id)
  if (!existing) return [...items, { ...product, quantity: 1 }]

  return items.map((line) => {
    if (line.id !== product.id) return line
    const nextQuantity = isValidQuantity(line.quantity) ? Math.min(line.quantity + 1, MAX_LINE_QUANTITY) : 1
    return { ...line, quantity: nextQuantity }
  })
}

/**
 * Pone al día un carrito guardado con el catálogo: toma precio y nombre y quita lo que ya no
 * existe. Si no cambia nada devuelve el mismo array.
 */
export function refreshCart<L extends Priced & { readonly name: string }>(
  items: L[],
  catalog: readonly (Priced & { readonly name: string })[],
): { items: L[]; repriced: L[]; removed: L[] } {
  const byId = new Map(catalog.map((candidate) => [candidate.id, candidate]))
  const next: L[] = []
  const repriced: L[] = []
  const removed: L[] = []
  let changed = false

  for (const line of items) {
    const product = byId.get(line.id)
    if (!product) {
      removed.push(line)
      changed = true
      continue
    }

    const samePrice = toMinorUnits(product.price) === toMinorUnits(line.price)
    if (samePrice && product.name === line.name) {
      next.push(line)
      continue
    }

    const updated = { ...line, name: product.name, price: product.price }
    next.push(updated)
    if (!samePrice) repriced.push(updated)
    changed = true
  }

  return { items: changed ? next : items, repriced, removed }
}

/** Fija la cantidad de una línea. Valores no válidos (< 1 o no enteros) se ignoran. */
export function updateQuantity<L extends { id: string; quantity: number }>(
  items: readonly L[],
  id: string,
  quantity: number,
): L[] {
  if (!isValidQuantity(quantity)) return [...items]
  const clamped = Math.min(quantity, MAX_LINE_QUANTITY)
  return items.map((line) => (line.id === id ? { ...line, quantity: clamped } : line))
}

export function removeFromCart<L extends { id: string }>(items: readonly L[], id: string): L[] {
  return items.filter((line) => line.id !== id)
}

export function cartItemCount(items: readonly { quantity: number }[]): number {
  return items.reduce((sum, line) => sum + assertQuantity(line.quantity), 0)
}

/** Total en céntimos: evita los errores de coma flotante de sumar euros. */
export function cartTotalCents(items: readonly { price: number; quantity: number }[]): number {
  return items.reduce((sum, line) => sum + toMinorUnits(line.price) * assertQuantity(line.quantity), 0)
}
