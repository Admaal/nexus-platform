import { describe, expect, it } from 'vitest'
import {
  addToCart,
  cartItemCount,
  cartTotalCents,
  MAX_LINE_QUANTITY,
  refreshCart,
  removeFromCart,
  updateQuantity,
} from './cart'

const keyboard = { id: 'k', name: 'Teclado', price: 189.5 }
const mouse = { id: 'm', name: 'Ratón', price: 95 }

describe('addToCart', () => {
  it('añade un producto nuevo con cantidad 1 conservando sus datos', () => {
    expect(addToCart([], keyboard)).toEqual([{ ...keyboard, quantity: 1 }])
  })

  it('incrementa la cantidad si el producto ya está', () => {
    const cart = addToCart(addToCart([], keyboard), keyboard)
    expect(cart).toEqual([{ ...keyboard, quantity: 2 }])
  })

  it('mantiene el orden y no toca las demás líneas', () => {
    const cart = addToCart(addToCart(addToCart([], keyboard), mouse), keyboard)
    expect(cart.map((l) => [l.id, l.quantity])).toEqual([['k', 2], ['m', 1]])
  })

  it('no supera la cantidad máxima por línea', () => {
    const full = [{ ...keyboard, quantity: MAX_LINE_QUANTITY }]
    expect(addToCart(full, keyboard)).toEqual(full)
  })

  it('normaliza cantidades corruptas existentes al añadir una unidad más', () => {
    expect(addToCart([{ ...keyboard, quantity: Number.NaN }], keyboard)).toEqual([{ ...keyboard, quantity: 1 }])
    expect(addToCart([{ ...keyboard, quantity: 0 }], keyboard)).toEqual([{ ...keyboard, quantity: 1 }])
    expect(addToCart([{ ...keyboard, quantity: -2 }], keyboard)).toEqual([{ ...keyboard, quantity: 1 }])
    expect(addToCart([{ ...keyboard, quantity: 1.5 }], keyboard)).toEqual([{ ...keyboard, quantity: 1 }])
  })

  it('no muta el carrito original', () => {
    const original = [{ ...keyboard, quantity: 1 }]
    addToCart(original, keyboard)
    expect(original).toEqual([{ ...keyboard, quantity: 1 }])
  })
})

describe('updateQuantity', () => {
  const cart = [{ ...keyboard, quantity: 2 }, { ...mouse, quantity: 1 }]

  it('fija la cantidad de la línea indicada', () => {
    expect(updateQuantity(cart, 'm', 5).map((l) => l.quantity)).toEqual([2, 5])
  })

  it('acepta los límites válidos: 1 y el máximo', () => {
    expect(updateQuantity(cart, 'k', 1)[0]?.quantity).toBe(1)
    expect(updateQuantity(cart, 'k', MAX_LINE_QUANTITY)[0]?.quantity).toBe(MAX_LINE_QUANTITY)
  })

  it('ignora cantidades menores que 1 (la línea se elimina con removeFromCart)', () => {
    expect(updateQuantity(cart, 'k', 0)).toEqual(cart)
    expect(updateQuantity(cart, 'k', -3)).toEqual(cart)
  })

  it('ignora cantidades no enteras', () => {
    expect(updateQuantity(cart, 'k', 1.5)).toEqual(cart)
  })

  it('limita la cantidad al máximo por línea', () => {
    expect(updateQuantity(cart, 'k', 5000)[0]?.quantity).toBe(MAX_LINE_QUANTITY)
  })

  it('no cambia nada si el id no existe', () => {
    expect(updateQuantity(cart, 'zzz', 3)).toEqual(cart)
  })
})

describe('removeFromCart', () => {
  it('elimina solo la línea indicada', () => {
    const cart = [{ ...keyboard, quantity: 2 }, { ...mouse, quantity: 1 }]
    expect(removeFromCart(cart, 'k')).toEqual([{ ...mouse, quantity: 1 }])
  })
})

describe('totales', () => {
  it('cuenta unidades, no líneas, y rechaza cantidades no válidas', () => {
    expect(cartItemCount([{ quantity: 2 }, { quantity: 3 }])).toBe(5)
    expect(cartItemCount([])).toBe(0)
    expect(() => cartItemCount([{ quantity: 0 }])).toThrow('INVALID_QUANTITY')
    expect(() => cartItemCount([{ quantity: -1 }])).toThrow('INVALID_QUANTITY')
    expect(() => cartItemCount([{ quantity: 1.5 }])).toThrow('INVALID_QUANTITY')
    expect(() => cartItemCount([{ quantity: Number.NaN }])).toThrow('INVALID_QUANTITY')
  })

  it('suma en céntimos sin errores de coma flotante y rechaza cantidades no válidas', () => {
    // 0.1 + 0.2 en flotante es 0.30000000000000004
    expect(cartTotalCents([{ price: 0.1, quantity: 1 }, { price: 0.2, quantity: 1 }])).toBe(30)
    expect(cartTotalCents([{ price: 189.5, quantity: 2 }, { price: 95, quantity: 1 }])).toBe(47400)
    // 1.005 * 100 en IEEE-754 es 100.49999999999999: debe redondear igual que toMinorUnits (101)
    expect(cartTotalCents([{ price: 1.005, quantity: 1 }])).toBe(101)
    expect(cartTotalCents([])).toBe(0)
    expect(() => cartTotalCents([{ price: 10, quantity: 0 }])).toThrow('INVALID_QUANTITY')
    expect(() => cartTotalCents([{ price: 10, quantity: -2 }])).toThrow('INVALID_QUANTITY')
    expect(() => cartTotalCents([{ price: 10, quantity: 1.5 }])).toThrow('INVALID_QUANTITY')
    expect(() => cartTotalCents([{ price: 10, quantity: Number.NaN }])).toThrow('INVALID_QUANTITY')
  })
})

describe('refreshCart', () => {
  const lines = [{ ...keyboard, quantity: 2 }, { ...mouse, quantity: 1 }]

  it('toma el precio del catálogo conservando la cantidad y dice qué cambió', () => {
    const result = refreshCart(lines, [{ ...keyboard, price: 199.5 }, mouse])

    expect(result.items).toEqual([{ ...keyboard, price: 199.5, quantity: 2 }, { ...mouse, quantity: 1 }])
    expect(result.repriced).toEqual([{ ...keyboard, price: 199.5, quantity: 2 }])
    expect(result.removed).toEqual([])
  })

  it('quita lo que ya no está en el catálogo', () => {
    const result = refreshCart(lines, [mouse])

    expect(result.items).toEqual([{ ...mouse, quantity: 1 }])
    expect(result.removed).toEqual([{ ...keyboard, quantity: 2 }])
    expect(result.repriced).toEqual([])
  })

  it('actualiza un nombre cambiado sin contarlo como cambio de precio', () => {
    const result = refreshCart(lines, [{ ...keyboard, name: 'Teclado 2' }, mouse])

    expect(result.items[0]).toEqual({ ...keyboard, name: 'Teclado 2', quantity: 2 })
    expect(result.repriced).toEqual([])
  })

  it('devuelve el mismo carrito si no cambia nada', () => {
    const result = refreshCart(lines, [mouse, keyboard])

    expect(result.items).toBe(lines)
    expect(result.repriced).toEqual([])
    expect(result.removed).toEqual([])
  })

  it('compara en céntimos: un resto de coma flotante no es un cambio', () => {
    const stored = [{ id: 'f', name: 'Funda', price: 0.1 + 0.2, quantity: 1 }]

    expect(refreshCart(stored, [{ id: 'f', name: 'Funda', price: 0.3 }]).items).toBe(stored)
  })

  it('compara 1.005 con la misma precisión que toMinorUnits', () => {
    const stored = [{ id: 'f', name: 'Funda', price: 1.005, quantity: 1 }]

    expect(refreshCart(stored, [{ id: 'f', name: 'Funda', price: 1.01 }]).items).toBe(stored)
    expect(refreshCart(stored, [{ id: 'f', name: 'Funda', price: 1.0 }]).repriced).toEqual([
      { id: 'f', name: 'Funda', price: 1.0, quantity: 1 },
    ])
  })
})
