import { describe, expect, it } from 'vitest'
import { formatTraceparent, isValidTraceparent, parseTraceparent } from './traceparent'

const VALID_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'
const VALID_SPAN_ID = '00f067aa0ba902b7'
const VALID_HEADER = `00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-01`

describe('parseTraceparent', () => {
  it('parsea un traceparent W3C válido con traceId, spanId y traceFlags numéricos', () => {
    expect(parseTraceparent(VALID_HEADER)).toEqual({
      traceId: VALID_TRACE_ID,
      spanId: VALID_SPAN_ID,
      traceFlags: 1,
    })
    expect(parseTraceparent(`00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-00`)).toEqual({
      traceId: VALID_TRACE_ID,
      spanId: VALID_SPAN_ID,
      traceFlags: 0,
    })
    expect(parseTraceparent(`00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-ff`)).toEqual({
      traceId: VALID_TRACE_ID,
      spanId: VALID_SPAN_ID,
      traceFlags: 255,
    })
  })

  it('rechaza valores que no son cadena, vacíos, con espacios, mayúsculas o versión distinta de 00', () => {
    expect(parseTraceparent(null)).toBeNull()
    expect(parseTraceparent(undefined)).toBeNull()
    expect(parseTraceparent(123)).toBeNull()
    expect(parseTraceparent('')).toBeNull()
    expect(parseTraceparent(` ${VALID_HEADER}`)).toBeNull()
    expect(parseTraceparent(`${VALID_HEADER} `)).toBeNull()
    expect(parseTraceparent(VALID_HEADER.toUpperCase())).toBeNull()
    expect(parseTraceparent(`01-${VALID_TRACE_ID}-${VALID_SPAN_ID}-01`)).toBeNull()
    expect(parseTraceparent(`ff-${VALID_TRACE_ID}-${VALID_SPAN_ID}-01`)).toBeNull()
    expect(parseTraceparent(`00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-01-extra`)).toBeNull()
  })

  it('rechaza traceId o spanId con todos ceros o longitud incorrecta', () => {
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${VALID_SPAN_ID}-01`)).toBeNull()
    expect(parseTraceparent(`00-${VALID_TRACE_ID}-${'0'.repeat(16)}-01`)).toBeNull()
    expect(parseTraceparent(`00-${VALID_TRACE_ID.slice(1)}-${VALID_SPAN_ID}-01`)).toBeNull()
    expect(parseTraceparent(`00-${VALID_TRACE_ID}-${VALID_SPAN_ID.slice(1)}-01`)).toBeNull()
    expect(parseTraceparent(`00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-1`)).toBeNull()
  })
})

describe('isValidTraceparent', () => {
  it('devuelve true solo para un traceparent válido', () => {
    expect(isValidTraceparent(VALID_HEADER)).toBe(true)
    expect(isValidTraceparent('not-a-traceparent')).toBe(false)
    expect(isValidTraceparent(`00-${'0'.repeat(32)}-${VALID_SPAN_ID}-01`)).toBe(false)
  })
})

describe('formatTraceparent', () => {
  it('formatea traceId, spanId y traceFlags a W3C traceparent en minúsculas', () => {
    expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: VALID_SPAN_ID, traceFlags: 1 })).toBe(VALID_HEADER)
    expect(formatTraceparent({ traceId: VALID_TRACE_ID.toUpperCase(), spanId: VALID_SPAN_ID.toUpperCase(), traceFlags: 0 })).toBe(
      `00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-00`,
    )
    expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: VALID_SPAN_ID, traceFlags: 255 })).toBe(
      `00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-ff`,
    )
  })

  it('devuelve null si traceId, spanId o traceFlags no son válidos', () => {
    expect(formatTraceparent({ traceId: '0'.repeat(32), spanId: VALID_SPAN_ID, traceFlags: 1 })).toBeNull()
    expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: '0'.repeat(16), traceFlags: 1 })).toBeNull()
    expect(formatTraceparent({ traceId: 'corto', spanId: VALID_SPAN_ID, traceFlags: 1 })).toBeNull()
    expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: 'corto', traceFlags: 1 })).toBeNull()
    expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: VALID_SPAN_ID, traceFlags: -1 })).toBeNull()
    expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: VALID_SPAN_ID, traceFlags: 256 })).toBeNull()
    expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: VALID_SPAN_ID, traceFlags: 1.5 })).toBeNull()
  })
})
