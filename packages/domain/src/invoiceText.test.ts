import { describe, expect, it } from 'vitest'
import { toPrintable, wrapText } from './invoiceText'

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
// Como WinAnsi en lo que aquí importa: ASCII, Latin-1 y el euro.
const supported = new Set([...range(0x20, 0x7e), ...range(0xa0, 0xff), 0x20ac])
const print = (text: string) => toPrintable(text, supported)

describe('toPrintable', () => {
  it('deja igual lo que la fuente admite', () => {
    expect(print('José Ñúñez, 4.º izq. - 12 €')).toBe('José Ñúñez, 4.º izq. - 12 €')
  })

  it('compone las tildes que llegan descompuestas', () => {
    expect(print('José')).toBe('José')
  })

  it('translitera lo que no está en la fuente', () => {
    expect(print('Łukasz Wiśniewski')).toBe('Lukasz Wisniewski')
    expect(print('łĐđĦħı')).toBe('lDdHhi')
    expect(print('ﬁn Ａ')).toBe('fin A')
  })

  it('sustituye por ? lo demás, uno por carácter', () => {
    expect(print('王伟')).toBe('??')
    expect(print('Ana 🎉')).toBe('Ana ?')
    expect(print('Юрий')).toBe('????')
  })

  it('convierte saltos y tabuladores en un espacio', () => {
    expect(print('a\nb\tc\u0007d')).toBe('a b c d')
  })

  it('descarta marcas y caracteres invisibles que la fuente no tiene', () => {
    expect(print('a​b️c')).toBe('abc')
  })
})

describe('wrapText', () => {
  const measure = (text: string) => [...text].length

  it('junta palabras mientras quepan', () => {
    expect(wrapText('uno dos tres cuatro', 8, measure)).toEqual(['uno dos', 'tres', 'cuatro'])
  })

  it('admite una línea que mide justo el ancho', () => {
    expect(wrapText('abcd efgh', 9, measure)).toEqual(['abcd efgh'])
  })

  it('parte una palabra más larga que la línea, como un email', () => {
    expect(wrapText('para nombre@dominio.es', 8, measure)).toEqual(['para', 'nombre@d', 'ominio.e', 's'])
  })

  it('no se atasca si un carácter ya es más ancho que la línea', () => {
    expect(wrapText('ab', 0, measure)).toEqual(['a', 'b'])
  })

  it('no genera líneas para un texto en blanco ni por espacios repetidos', () => {
    expect(wrapText('   ', 8, measure)).toEqual([])
    expect(wrapText(' a   b ', 8, measure)).toEqual(['a b'])
  })
})
