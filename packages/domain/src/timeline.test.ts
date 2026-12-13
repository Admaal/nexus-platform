import { describe, expect, it } from 'vitest'
import { buildTimeline } from './timeline'

const states = (steps: ReturnType<typeof buildTimeline>) => steps.map((s) => s.state)
/** Estados tras el cobro, ya hecho en todo pedido pagado. */
const afterPayment = (steps: ReturnType<typeof buildTimeline>) => states(steps).slice(1)

describe('buildTimeline con cobro', () => {
  it('un pedido esperando el pago muestra el cobro en curso y nada más hecho', () => {
    const steps = buildTimeline({ status: 'AWAITING_PAYMENT' }, [])
    expect(steps.map((s) => s.key)).toEqual(['payment', 'received', 'invoice', 'email', 'shipment'])
    expect(steps.map((s) => s.event)).toEqual([
      'payment.succeeded', 'order.created', 'invoice.generated', 'email.sent', 'shipment.started',
    ])
    expect(states(steps)).toEqual(['current', 'pending', 'pending', 'pending', 'pending'])
  })

  it('un pedido cancelado marca el cobro como fallido', () => {
    expect(states(buildTimeline({ status: 'CANCELLED' }, []))).toEqual([
      'failed', 'pending', 'pending', 'pending', 'pending',
    ])
  })

  it('un pedido pagado tiene el cobro hecho', () => {
    expect(states(buildTimeline({ status: 'PENDING' }, []))[0]).toBe('done')
  })
})

describe('buildTimeline', () => {
  it('lista los hitos en orden con el evento técnico de cada uno', () => {
    const steps = buildTimeline({ status: 'PENDING' }, [])
    expect(steps.map((s) => s.key)).toEqual(['payment', 'received', 'invoice', 'email', 'shipment'])
    expect(steps.map((s) => s.event)).toEqual([
      'payment.succeeded',
      'order.created',
      'invoice.generated',
      'email.sent',
      'shipment.started',
    ])
  })

  it('un pedido recién creado tiene recibido hecho y la factura en curso', () => {
    expect(afterPayment(buildTimeline({ status: 'PENDING' }, []))).toEqual(['done', 'current', 'pending', 'pending'])
  })

  it('avanza el paso en curso según los pasos completados', () => {
    expect(afterPayment(buildTimeline({ status: 'PROCESSING' }, ['invoice']))).toEqual(['done', 'done', 'current', 'pending'])
    expect(afterPayment(buildTimeline({ status: 'PROCESSING' }, ['invoice', 'email']))).toEqual([
      'done', 'done', 'done', 'current',
    ])
  })

  it('un pedido completado lo muestra todo hecho', () => {
    expect(afterPayment(buildTimeline({ status: 'COMPLETED' }, ['invoice', 'email', 'shipment']))).toEqual([
      'done', 'done', 'done', 'done',
    ])
  })

  it('COMPLETED implica todo hecho aunque aún no lleguen los pasos registrados', () => {
    expect(afterPayment(buildTimeline({ status: 'COMPLETED' }, []))).toEqual(['done', 'done', 'done', 'done'])
    expect(afterPayment(buildTimeline({ status: 'PROCESSING' }, []))).toEqual(['done', 'current', 'pending', 'pending'])
  })

  it('un pedido fallido marca como fallido el primer paso pendiente y deja el resto pendiente', () => {
    expect(afterPayment(buildTimeline({ status: 'FAILED' }, ['invoice']))).toEqual(['done', 'done', 'failed', 'pending'])
    expect(afterPayment(buildTimeline({ status: 'FAILED' }, []))).toEqual(['done', 'failed', 'pending', 'pending'])
  })

  it('el orden de llegada de los pasos no importa', () => {
    expect(afterPayment(buildTimeline({ status: 'PROCESSING' }, ['email', 'invoice']))).toEqual([
      'done', 'done', 'done', 'current',
    ])
  })

  it('un paso hecho tras uno pendiente no rompe la secuencia', () => {
    // email hecho pero invoice no: el primer pendiente sigue siendo invoice
    expect(afterPayment(buildTimeline({ status: 'PROCESSING' }, ['email']))).toEqual(['done', 'current', 'done', 'pending'])
  })
})

describe('buildTimeline con cancelación', () => {
  it('un pedido en reembolso conserva lo hecho, deja pendiente el resto y muestra el reembolso en curso', () => {
    const steps = buildTimeline({ status: 'REFUNDING' }, ['invoice', 'email'])
    expect(steps.map((s) => s.key)).toEqual(['payment', 'received', 'invoice', 'email', 'shipment', 'refund'])
    expect(steps.map((s) => s.event)).toEqual([
      'payment.succeeded', 'order.created', 'invoice.generated', 'email.sent', 'shipment.started', 'refund.succeeded',
    ])
    expect(steps.at(-1)).toEqual({ key: 'refund', event: 'refund.succeeded', state: 'current' })
    expect(states(steps)).toEqual(['done', 'done', 'done', 'done', 'pending', 'current'])
  })

  it('un pedido reembolsado muestra el reembolso hecho', () => {
    const steps = buildTimeline({ status: 'REFUNDED' }, ['invoice', 'email', 'shipment'])
    expect(states(steps)).toEqual(['done', 'done', 'done', 'done', 'done', 'done'])
  })

  it('un pedido reembolsado sin pasos registrados no los da por hechos', () => {
    expect(states(buildTimeline({ status: 'REFUNDED' }, []))).toEqual([
      'done', 'done', 'pending', 'pending', 'pending', 'done',
    ])
  })
})
