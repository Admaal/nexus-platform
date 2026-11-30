/** Límites de un pedido: espejo de lo que valida place_order en el servidor. */
export const ORDER_LIMITS = {
  maxLines: 20,
  name: { min: 2, max: 80 },
  email: { max: 254 },
  address: { min: 5, max: 200 },
} as const
