import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Locator, type Page } from '@playwright/test'

const SUPABASE_URL = process.env['SUPABASE_URL'] ?? 'http://127.0.0.1:54321'
const SERVICE_ROLE_KEY = process.env['SERVICE_ROLE_KEY'] ?? ''
const WORKER_SECRET = process.env['ORDER_WORKER_SECRET'] ?? 'local-worker-secret'
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

/** En producción despierta al worker pg_net/pg_cron; en local lo hacemos nosotros. */
async function kickWorker(): Promise<void> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/order-worker`, {
    method: 'POST',
    headers: { 'X-API-Key': WORKER_SECRET, 'Content-Type': 'application/json' },
    body: '{}',
  })
  expect(res.ok, `order-worker devolvió HTTP ${res.status}`).toBe(true)
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const axe = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()
  expect(
    axe.violations.map(
      (v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ') + ' ' + (n.any[0]?.message ?? '')).join(' | '),
    ),
  ).toEqual([])
}

async function createAuthUser(opts: { email: string; password: string; role?: string }): Promise<string> {
  const created = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: opts.email,
      password: opts.password,
      email_confirm: true,
      ...(opts.role ? { app_metadata: { role: opts.role } } : {}),
    }),
  })
  expect(created.status).toBe(200)
  const json = (await created.json()) as { id: string }
  return json.id
}

async function deleteAuthUser(userId: string): Promise<void> {
  await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
    method: 'DELETE',
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  }).catch(() => undefined)
}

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
  if ((await orderCard.locator('details').getAttribute('open')) === null) {
    await orderCard.getByText('Cómo funciona').click()
  }
  await expect(orderCard.locator('.timeline__item--done')).toHaveCount(5)
  await expect(timeline).toContainText('Envío en marcha — completado')

  // El panel de pedidos abierto, con línea temporal, cumple WCAG 2.1 AA.
  await expectNoAxeViolations(page)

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

  await expectNoAxeViolations(page)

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

test('el asistente propone cancelar, permite rechazar y solo cancela al confirmar', async ({ page }) => {
  // 95 €: por debajo del umbral, confirmar reembolsa sin esperar a un operador.
  const orderCard = await buy(page, 'Ratón Ergonómico X', 'Katherine Johnson')
  const orders = page.getByRole('dialog', { name: 'Mis pedidos' })

  // El modelo es el fake de AGENT_FAKE=true: mismas herramientas y mismas RPC que Gemini.
  await page.getByRole('button', { name: 'Abrir el asistente' }).click()
  const help = page.getByRole('dialog', { name: 'Asistente' })
  await help.getByLabel('Tu mensaje').fill('Cancela mi pedido, por favor')
  await help.getByRole('button', { name: 'Enviar' }).click()

  const proposal = help.getByRole('group', { name: /^Cancelar el pedido [0-9A-F]{8}$/ })
  await expect(proposal).toContainText('Se te devolverán')

  await expectNoAxeViolations(page)

  // Primero probamos el rechazo explícito («No, gracias»): no cancela el pedido.
  await proposal.getByRole('button', { name: 'No, gracias' }).click()
  await expect(proposal).toContainText('Vale, no se cancela.')

  // Proponer de nuevo en un chat nuevo y comprobar que no cambia nada hasta confirmar.
  await help.getByRole('button', { name: 'Nuevo chat' }).click()
  await help.getByLabel('Tu mensaje').fill('Cancela mi pedido, por favor')
  await help.getByRole('button', { name: 'Enviar' }).click()
  const secondProposal = help.getByRole('group', { name: /^Cancelar el pedido [0-9A-F]{8}$/ })
  await expect(secondProposal).toContainText('Se te devolverán')

  await help.getByRole('button', { name: 'Cerrar', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Abrir el asistente' })).toBeFocused()
  await page.getByRole('button', { name: 'Pedidos' }).click()
  await expect(orderCard.getByRole('button', { name: 'Cancelar pedido' })).toBeVisible()
  await orders.getByRole('button', { name: 'Cerrar' }).click()

  await page.getByRole('button', { name: 'Abrir el asistente' }).click()
  await expect(secondProposal).toBeVisible()

  // Un chat nuevo empieza vacío (y pasa otra vez por Turnstile); el anterior sigue en «Tus chats».
  await help.getByRole('button', { name: 'Nuevo chat' }).click()
  await expect(secondProposal).toBeHidden()
  await help.getByLabel('Tu mensaje').fill('¿Dónde está mi pedido?')
  await help.getByRole('button', { name: 'Enviar' }).click()
  await expect(help.locator('.support__msg--assistant')).toHaveCount(1)
  await expect(secondProposal).toBeHidden()
  await help.getByRole('button', { name: 'Tus chats' }).click()
  const chats = help.getByRole('list', { name: 'Tus chats' })
  await expect(chats.getByRole('listitem')).toHaveCount(3)
  await chats.getByRole('button', { name: /Cancela mi pedido/ }).first().click()

  await secondProposal.getByRole('button', { name: 'Confirmar cancelación' }).click()
  await expect(secondProposal).toContainText('Pedido cancelado. El reembolso ya está en marcha.')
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
  const operatorId = await createAuthUser({ email, password, role: 'operator' })

  const fleet = await page.context().newPage()
  try {
    await fleet.goto('http://localhost:5174/aprobaciones')
    await fleet.getByLabel('Correo').fill(email)
    await fleet.getByLabel('Contraseña').fill(password)
    await fleet.getByRole('button', { name: 'Entrar' }).click()
    const approve = fleet.getByRole('button', { name: `Aprobar el reembolso del pedido ${ref}` })
    await expect(approve).toBeVisible()

    await expectNoAxeViolations(fleet)

    await approve.click()
    const confirmApprove = fleet.getByRole('button', { name: `Confirmar aprobación del reembolso del pedido ${ref}` })
    await expect(confirmApprove).toBeVisible()
    await expectNoAxeViolations(fleet)

    await confirmApprove.click()
    await expect(fleet.getByRole('status')).toHaveText(`Pedido ${ref}: reembolso aprobado.`)
  } finally {
    await fleet.close()
    await deleteAuthUser(operatorId)
  }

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

test('más de 200 €: cuenta sin rol ve denegación y un operador puede rechazar sin cancelar el pedido', async ({
  page,
  browser,
}) => {
  const orderCard = await buy(page, 'Auriculares Noise Cancelling', 'Margaret Hamilton')

  await page.getByRole('button', { name: 'Abrir el asistente' }).click()
  const help = page.getByRole('dialog', { name: 'Asistente' })
  await help.getByLabel('Tu mensaje').fill('Cancela mi pedido, por favor')
  await help.getByRole('button', { name: 'Enviar' }).click()
  const proposal = help.getByRole('group', { name: /^Cancelar el pedido [0-9A-F]{8}$/ })
  const ref = (await proposal.getAttribute('aria-label'))?.slice(-8) ?? ''
  await proposal.getByRole('button', { name: 'Confirmar cancelación' }).click()
  await expect(proposal).toContainText(/Un operador revisará el reembolso de 349,99\s€/)
  await page.getByRole('button', { name: 'Cerrar el asistente' }).click()

  const ts = Date.now()
  const nonOpEmail = `cliente-${ts}@example.com`
  const opEmail = `operador-rechazo-${ts}@example.com`
  const password = `pw-${ts}-local`
  const nonOpId = await createAuthUser({ email: nonOpEmail, password })
  const opId = await createAuthUser({ email: opEmail, password, role: 'operator' })

  const fleetContext = await browser.newContext()
  const fleet = await fleetContext.newPage()
  try {
    await fleet.goto('http://localhost:5174/aprobaciones')
    await fleet.getByLabel('Correo').fill(nonOpEmail)
    await fleet.getByLabel('Contraseña').fill(password)
    await fleet.getByRole('button', { name: 'Entrar' }).click()
    await expect(fleet.getByText('Esta cuenta no es de operador.')).toBeVisible()
    await fleet.getByRole('button', { name: 'Cerrar sesión' }).click()

    await fleet.getByLabel('Correo').fill(opEmail)
    await fleet.getByLabel('Contraseña').fill(password)
    await fleet.getByRole('button', { name: 'Entrar' }).click()
    const reject = fleet.getByRole('button', { name: `Rechazar el reembolso del pedido ${ref}` })
    await expect(reject).toBeVisible()
    await reject.click()
    await expect(fleet.getByRole('status')).toHaveText(`Pedido ${ref}: reembolso rechazado.`)
  } finally {
    await fleetContext.close()
    await deleteAuthUser(nonOpId)
    await deleteAuthUser(opId)
  }

  // El pedido sigue en marcha porque el operador rechazó el reembolso.
  await page.getByRole('button', { name: 'Pedidos' }).click()
  await expect(orderCard.getByRole('button', { name: 'Cancelar pedido' })).toBeVisible()
})
