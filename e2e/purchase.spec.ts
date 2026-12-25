import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Locator, type Page } from '@playwright/test'

const SUPABASE_URL = process.env['SUPABASE_URL'] ?? 'http://127.0.0.1:54321'
const SERVICE_ROLE_KEY = process.env['SERVICE_ROLE_KEY'] ?? ''
const WORKER_SECRET = process.env['ORDER_WORKER_SECRET'] ?? 'local-worker-secret'

/** En producción despierta al worker pg_net/pg_cron; en local lo hacemos nosotros. */
async function kickWorker(): Promise<void> {
  await fetch(`${SUPABASE_URL}/functions/v1/order-worker`, {
    method: 'POST',
    headers: { 'X-API-Key': WORKER_SECRET, 'Content-Type': 'application/json' },
    body: '{}',
  })
}

test('compra → factura firmada → seguimiento en el panel de flota', async ({ page, context, request }) => {
  // La app abre la factura con window.open: lo capturamos para inspeccionar la URL firmada.
  await page.addInitScript(() => {
    window.open = (url) => {
      ;(window as unknown as { __opened?: string }).__opened = String(url)
      return null
    }
  })

  // ---- Tienda: elegir producto y pagar ----
  await page.goto('/')
  await page.getByRole('button', { name: 'Añadir' }).first().click()
  await page.getByRole('button', { name: 'Carrito' }).click()
  await page.getByRole('button', { name: /Proceder al pago/ }).click()

  await expect(page.getByRole('heading', { name: 'Finalizar compra' })).toBeVisible()
  await page.getByLabel('Nombre completo').fill('Ada Lovelace')
  await page.getByLabel('Correo electrónico').fill(`ada-${Date.now()}@example.com`)
  await page.getByLabel('Dirección de envío').fill('Calle Mayor 1, 28001 Madrid')
  await page.getByRole('button', { name: /Confirmar Pedido/ }).click()

  // ---- El pedido aparece y el worker lo procesa ----
  await expect(page.getByRole('heading', { name: 'Mis Pedidos' })).toBeVisible()
  const orderCard = page.locator('.order-card').first()
  await expect(orderCard).toContainText('Ref:')

  // Línea temporal: cobrado (proveedor fake en local y CI), la factura está en curso y aún no hay envío.
  const timeline = orderCard.getByRole('list', { name: 'Progreso del pedido' })
  await expect(timeline).toContainText('Pago confirmado — completado')
  await expect(timeline).toContainText('Pedido recibido — completado')
  await expect(timeline).toContainText('Factura generada — en curso')
  await expect(timeline).toContainText('Envío en marcha — pendiente')

  await kickWorker()

  // ---- Factura: descarga con URL firmada ----
  const invoiceButton = orderCard.getByRole('button', { name: /Descargar Factura PDF/ })
  await expect(invoiceButton).toBeVisible({ timeout: 30_000 })

  // La línea temporal se completa en vivo (Realtime sobre order_event_steps).
  await page.emulateMedia({ reducedMotion: 'reduce' })
  if ((await orderCard.locator('details').getAttribute('open')) === null) {
    await orderCard.getByText('Cómo funciona').click()
  }
  await expect(orderCard.locator('.timeline__item--done')).toHaveCount(5)
  await expect(timeline).toContainText('Envío en marcha — completado')

  // El panel de pedidos abierto, con línea temporal, cumple WCAG 2.1 AA.
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(axe.violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ') + ' ' + (n.any[0]?.message ?? '')).join(' | '))).toEqual([])

  await invoiceButton.click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __opened?: string }).__opened ?? '')).toContain(
    '/storage/v1/object/sign/invoices/',
  )
  const signedUrl = await page.evaluate(() => (window as unknown as { __opened?: string }).__opened ?? '')

  const pdf = await request.get(signedUrl)
  expect(pdf.ok()).toBe(true)
  expect(pdf.headers()['content-type']).toContain('application/pdf')

  // Sin firma, la factura no es accesible.
  const unsigned = await request.get(signedUrl.split('?')[0] ?? '')
  expect(unsigned.ok()).toBe(false)

  // ---- Seguimiento: el panel de flota arranca y envía telemetría ----
  const trackingHref = await orderCard.getByRole('link', { name: /Rastrear Envío/ }).getAttribute('href')
  expect(trackingHref).toContain('tracking_id=')
  const orderId = new URL(trackingHref ?? '').searchParams.get('tracking_id') ?? ''
  expect(orderId).toMatch(/^[0-9a-f-]{36}$/)

  const fleet = await context.newPage()
  await fleet.goto(trackingHref ?? '')
  await expect(fleet.getByText('Rastreo de Envío')).toBeVisible()
  await expect(fleet.getByText(`Pedido Ref: ${orderId.split('-')[0]?.toUpperCase()}`)).toBeVisible()
  await expect(fleet.getByText('En tránsito hacia Peligros')).toBeVisible({ timeout: 20_000 })

  // Y vuelve en vivo: la posición de la tarjeta solo puede llegar por Realtime.
  await expect(fleet.getByText(/Última posición: -?\d+\.\d+, -?\d+\.\d+/)).toBeVisible()

  // La telemetría del navegador llegó a la base de datos pasando por la Edge Function.
  await expect
    .poll(async () => {
      const res = await request.get(
        `${SUPABASE_URL}/rest/v1/telemetry?truck_id=eq.${orderId}&select=id`,
        { headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` } },
      )
      return ((await res.json()) as unknown[]).length
    })
    .toBeGreaterThan(0)

  // ---- Entrega: la decide el servidor al recibir una posición en destino ----
  await expect(fleet.getByText('¡Pedido Entregado con éxito!')).toBeHidden()
  // El viaje completo dura más de 100 s: la última posición se envía desde el test.
  const arrival = await request.post(`${SUPABASE_URL}/functions/v1/telemetry-ingest`, {
    data: { truck_id: orderId, location: { lat: 37.23051, lon: -3.628562 } },
  })
  expect(arrival.ok()).toBe(true)
  await expect(fleet.getByText('¡Pedido Entregado con éxito!')).toBeVisible()
  await expect(fleet.getByText('Envío: Entregado')).toBeVisible()

  // ---- Reabrir el enlace no arranca otro viaje ----
  const pings: string[] = []
  const reopened = await context.newPage()
  reopened.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/telemetry-ingest')) pings.push(req.url())
  })
  await reopened.goto(trackingHref ?? '')
  await expect(reopened.getByText('¡Pedido Entregado con éxito!')).toBeVisible()
  await expect(reopened.getByText(/Última posición: -?\d+\.\d+, -?\d+\.\d+/)).toBeVisible()
  await reopened.waitForTimeout(5_000)
  expect(pings).toEqual([])

  // Estado final del pedido y pasos registrados (comprobación de servidor).
  const steps = await request.get(`${SUPABASE_URL}/rest/v1/order_event_steps?order_id=eq.${orderId}&select=step`, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  expect(((await steps.json()) as { step: string }[]).map((s) => s.step).sort()).toEqual(['email', 'invoice', 'shipment'])
})

test('cancelar un pedido pagado lo reembolsa y detiene el envío', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Añadir' }).first().click()
  await page.getByRole('button', { name: 'Carrito' }).click()
  await page.getByRole('button', { name: /Proceder al pago/ }).click()
  await page.getByLabel('Nombre completo').fill('Grace Hopper')
  await page.getByLabel('Correo electrónico').fill(`grace-${Date.now()}@example.com`)
  await page.getByLabel('Dirección de envío').fill('Calle Mayor 2, 28001 Madrid')
  await page.getByRole('button', { name: /Confirmar Pedido/ }).click()

  await expect(page.getByRole('heading', { name: 'Mis Pedidos' })).toBeVisible()
  const orderCard = page.locator('.order-card').first()
  await expect(orderCard.getByRole('list', { name: 'Progreso del pedido' })).toContainText('Pago confirmado — completado')

  // Confirmación en la propia tarjeta: el foco va a «Sí, cancelar» y avisa de la devolución.
  await orderCard.getByRole('button', { name: 'Cancelar pedido' }).click()
  const confirm = orderCard.getByRole('group', { name: '¿Cancelar el pedido?' })
  await expect(confirm).toContainText('Se te devolverán')
  await expect(confirm.getByRole('button', { name: 'Sí, cancelar' })).toBeFocused()

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(axe.violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(' | '))).toEqual([])

  await confirm.getByRole('button', { name: 'Sí, cancelar' }).click()

  // El worker ejecuta el reembolso (proveedor fake en local y CI) y la tarjeta se actualiza en vivo.
  await expect
    .poll(
      async () => {
        await kickWorker()
        return orderCard.textContent()
      },
      { timeout: 30_000 },
    )
    .toContain('Pedido cancelado y reembolsado.')
  await expect(orderCard.getByRole('list', { name: 'Progreso del pedido' })).toContainText('Reembolso — completado')
  await expect(orderCard.getByRole('button', { name: 'Cancelar pedido' })).toHaveCount(0)
})

/** Compra un producto concreto del catálogo; el umbral del operador depende del importe (ADR 0016). */
async function buy(page: Page, product: string, name: string): Promise<Locator> {
  await page.goto('/')
  await page.locator('.product-card', { hasText: product }).getByRole('button', { name: 'Añadir' }).click()
  await page.getByRole('button', { name: 'Carrito' }).click()
  await page.getByRole('button', { name: /Proceder al pago/ }).click()
  await page.getByLabel('Nombre completo').fill(name)
  await page.getByLabel('Correo electrónico').fill(`${name.split(' ')[0]?.toLowerCase()}-${Date.now()}@example.com`)
  await page.getByLabel('Dirección de envío').fill('Calle Mayor 3, 28001 Madrid')
  await page.getByRole('button', { name: /Confirmar Pedido/ }).click()
  const orders = page.getByRole('dialog', { name: 'Mis pedidos' })
  const orderCard = orders.locator('.order-card').first()
  await expect(orderCard.getByRole('list', { name: 'Progreso del pedido' })).toContainText('Pago confirmado — completado')
  await orders.getByRole('button', { name: 'Cerrar' }).click()
  return orderCard
}

test('el asistente propone cancelar y solo se cancela al confirmar', async ({ page }) => {
  // 95 €: por debajo del umbral, confirmar reembolsa sin esperar a un operador.
  await page.goto('/')
  await page.locator('.product-card', { hasText: 'Ratón Ergonómico X' }).getByRole('button', { name: 'Añadir' }).click()
  await page.getByRole('button', { name: 'Carrito' }).click()
  await page.getByRole('button', { name: /Proceder al pago/ }).click()
  await page.getByLabel('Nombre completo').fill('Katherine Johnson')
  await page.getByLabel('Correo electrónico').fill(`katherine-${Date.now()}@example.com`)
  await page.getByLabel('Dirección de envío').fill('Calle Mayor 3, 28001 Madrid')
  await page.getByRole('button', { name: /Confirmar Pedido/ }).click()

  const orders = page.getByRole('dialog', { name: 'Mis pedidos' })
  const orderCard = orders.locator('.order-card').first()
  await expect(orderCard.getByRole('list', { name: 'Progreso del pedido' })).toContainText('Pago confirmado — completado')
  await orders.getByRole('button', { name: 'Cerrar' }).click()

  // El modelo es el fake de AGENT_FAKE=true: mismas herramientas y mismas RPC que Gemini.
  await page.getByRole('button', { name: 'Abrir el asistente' }).click()
  const help = page.getByRole('dialog', { name: 'Asistente' })
  await help.getByLabel('Tu mensaje').fill('Cancela mi pedido, por favor')
  await help.getByRole('button', { name: 'Enviar' }).click()

  const proposal = help.getByRole('group', { name: /^Cancelar el pedido [0-9A-F]{8}$/ })
  await expect(proposal).toContainText('Se te devolverán')

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(axe.violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(' | '))).toEqual([])

  // Proponer no cambia nada: el pedido sigue en marcha hasta que la persona confirma.
  await help.getByRole('button', { name: 'Cerrar', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Abrir el asistente' })).toBeFocused()
  await page.getByRole('button', { name: 'Pedidos' }).click()
  await expect(orderCard.getByRole('button', { name: 'Cancelar pedido' })).toBeVisible()
  await orders.getByRole('button', { name: 'Cerrar' }).click()

  await page.getByRole('button', { name: 'Abrir el asistente' }).click()
  await expect(proposal).toBeVisible()

  // Un chat nuevo empieza vacío (y pasa otra vez por Turnstile); el anterior sigue en «Tus chats».
  await help.getByRole('button', { name: 'Nuevo chat' }).click()
  await expect(proposal).toBeHidden()
  await help.getByLabel('Tu mensaje').fill('¿Dónde está mi pedido?')
  await help.getByRole('button', { name: 'Enviar' }).click()
  await expect(help.locator('.support__msg--assistant')).toHaveCount(1)
  await expect(proposal).toBeHidden()
  await help.getByRole('button', { name: 'Tus chats' }).click()
  const chats = help.getByRole('list', { name: 'Tus chats' })
  await expect(chats.getByRole('listitem')).toHaveCount(2)
  await chats.getByRole('button', { name: /Cancela mi pedido/ }).click()

  await proposal.getByRole('button', { name: 'Confirmar cancelación' }).click()
  await expect(proposal).toContainText('Pedido cancelado. El reembolso ya está en marcha.')
  await page.getByRole('button', { name: 'Cerrar el asistente' }).click()

  await page.getByRole('button', { name: 'Pedidos' }).click()
  await expect
    .poll(
      async () => {
        await kickWorker()
        return orderCard.textContent()
      },
      { timeout: 30_000 },
    )
    .toContain('Pedido cancelado y reembolsado.')
})

test('más de 200 €: el asistente deja el reembolso esperando y un operador lo aprueba', async ({ page }) => {
  const orderCard = await buy(page, 'Auriculares Noise Cancelling', 'Grace Hopper')

  await page.getByRole('button', { name: 'Abrir el asistente' }).click()
  const help = page.getByRole('dialog', { name: 'Asistente' })
  await help.getByLabel('Tu mensaje').fill('Cancela mi pedido, por favor')
  await help.getByRole('button', { name: 'Enviar' }).click()
  const proposal = help.getByRole('group', { name: /^Cancelar el pedido [0-9A-F]{8}$/ })
  const ref = (await proposal.getAttribute('aria-label'))?.slice(-8) ?? ''
  await proposal.getByRole('button', { name: 'Confirmar cancelación' }).click()
  await expect(proposal).toContainText(/Un operador revisará el reembolso de 349,99\s€/)
  await page.getByRole('button', { name: 'Cerrar el asistente' }).click()

  // Confirmar no cancela: el pedido sigue en marcha hasta que decide el operador.
  await page.getByRole('button', { name: 'Pedidos' }).click()
  await expect(orderCard.getByRole('button', { name: 'Cancelar pedido' })).toBeVisible()

  // Operador de prueba: solo service_role puede darle el rol (app_metadata).
  const email = `operador-${Date.now()}@example.com`
  const password = `op-${Date.now()}-local`
  const created = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true, app_metadata: { role: 'operator' } }),
  })
  expect(created.status).toBe(200)

  const fleet = await page.context().newPage()
  await fleet.goto('http://localhost:5174/aprobaciones')
  await fleet.getByLabel('Correo').fill(email)
  await fleet.getByLabel('Contraseña').fill(password)
  await fleet.getByRole('button', { name: 'Entrar' }).click()
  const approve = fleet.getByRole('button', { name: `Aprobar el reembolso del pedido ${ref}` })
  await expect(approve).toBeVisible()

  const axe = await new AxeBuilder({ page: fleet }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(axe.violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(' | '))).toEqual([])

  await approve.click()
  await fleet.getByRole('button', { name: `Confirmar aprobación del reembolso del pedido ${ref}` }).click()
  await expect(fleet.getByRole('status')).toHaveText(`Pedido ${ref}: reembolso aprobado.`)
  await fleet.close()

  await expect
    .poll(
      async () => {
        await kickWorker()
        return orderCard.textContent()
      },
      { timeout: 30_000 },
    )
    .toContain('Pedido cancelado y reembolsado.')
})
