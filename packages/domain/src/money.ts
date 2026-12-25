// Formateo puro de importes en euros (céntimos -> moneda española).

const EUR_FORMAT = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' })

/** Formatea un importe en céntimos de euro según el formato español (ej. 34999 -> «349,99 €»). */
export function formatEurFromMinor(minor: number): string {
  if (!Number.isFinite(minor)) throw new Error('INVALID_AMOUNT')
  return EUR_FORMAT.format(minor / 100)
}
