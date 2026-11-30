// Texto de la factura: qué puede pintar la fuente y cómo se reparte en líneas.
// Sin imports: el worker (Deno) lo importa por ruta relativa.

/** Letras latinas sin descomposición Unicode, con el sustituto que se lee igual. */
const FALLBACKS: Readonly<Record<string, string>> = { Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', Ħ: 'H', ħ: 'h', ı: 'i' }

/**
 * Deja `text` solo con caracteres que la fuente admite: translitera lo que puede, descarta
 * marcas e invisibles y pone `?` en el resto. Así ningún nombre hace fallar la factura.
 */
export function toPrintable(text: string, supported: ReadonlySet<number>): string {
  const admits = (value: string) => [...value].every((char) => supported.has(char.codePointAt(0) as number))

  return [...text.normalize('NFC')]
    .map((char) => {
      if (/[\s\p{Cc}]/u.test(char)) return ' '
      if (admits(char)) return char
      const plain = FALLBACKS[char] ?? char.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '')
      return admits(plain) ? plain : '?'
    })
    .join('')
}

/** Reparte `text` en líneas de como mucho `maxWidth`; parte las palabras que no caben solas. */
export function wrapText(text: string, maxWidth: number, measure: (value: string) => number): string[] {
  const lines: string[] = []
  let line = ''

  for (const word of text.split(' ').filter(Boolean)) {
    const joined = line ? `${line} ${word}` : word
    if (measure(joined) <= maxWidth) {
      line = joined
      continue
    }
    if (line) lines.push(line)
    line = ''
    for (const char of word) {
      if (line && measure(line + char) > maxWidth) {
        lines.push(line)
        line = ''
      }
      line += char
    }
  }

  if (line) lines.push(line)
  return lines
}
