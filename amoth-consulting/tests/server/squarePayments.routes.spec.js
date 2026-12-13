import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockDb } = vi.hoisted(() => ({
  mockDb: { get: vi.fn(), run: vi.fn() },
}))

vi.mock('../../server/src/database/db.js', () => ({
  getDb: () => mockDb,
}))

import {
  createSquareCheckoutRoute,
  squareWebhookRoute,
} from '../../server/src/routes/squarePayments.js'

const configKeys = [
  'SQUARE_ACCESS_TOKEN',
  'SQUARE_LOCATION_ID',
  'SQUARE_ENVIRONMENT',
  'SQUARE_API_VERSION',
  'SQUARE_WEBHOOK_SIGNATURE_KEY',
  'SQUARE_WEBHOOK_NOTIFICATION_URL',
  'FRONTEND_URL',
  'NODE_ENV',
]
const originalEnv = Object.fromEntries(configKeys.map((key) => [key, process.env[key]]))

function createReply() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code
      return this
    },
    send(payload) {
      this.payload = payload
      return payload
    },
  }
}

function createFastify() {
  const routes = {}
  return {
    post(path, optionsOrHandler, maybeHandler) {
      routes[path] = maybeHandler || optionsOrHandler
    },
    removeContentTypeParser: vi.fn(),
    addContentTypeParser: vi.fn(),
    routes,
  }
}

function signWebhook(body, signatureKey, notificationUrl) {
  return createHmac('sha256', signatureKey)
    .update(notificationUrl)
    .update(body)
    .digest('base64')
}

describe('Square payment routes', () => {
  beforeEach(() => {
    mockDb.get.mockReset()
    mockDb.run.mockReset()
    vi.stubGlobal('fetch', vi.fn())
    Object.assign(process.env, {
      SQUARE_ACCESS_TOKEN: 'sandbox-token',
      SQUARE_LOCATION_ID: 'sandbox-location',
      SQUARE_ENVIRONMENT: 'sandbox',
      SQUARE_API_VERSION: '2025-10-16',
      SQUARE_WEBHOOK_SIGNATURE_KEY: 'test-signature-key',
      SQUARE_WEBHOOK_NOTIFICATION_URL: 'https://app.example.test/api/webhooks/square',
      FRONTEND_URL: 'https://app.example.test',
      NODE_ENV: 'test',
    })
  })

  afterEach(() => {
    for (const key of configKeys) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
    vi.unstubAllGlobals()
  })

  it('creates a hosted sandbox checkout using the invoice amount from the database', async () => {
    const fastify = createFastify()
    await createSquareCheckoutRoute(fastify)
    mockDb.get.mockResolvedValueOnce({
      id: 41,
      invoiceNumber: 'INV-041',
      amount: '125.50',
      description: 'Consulting services',
      status: 'Pending',
      email: 'buyer@example.com',
      payment_url: null,
    })
    mockDb.run.mockResolvedValueOnce({ lastID: 41 })
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        payment_link: {
          id: 'link-41',
          order_id: 'order-41',
          url: 'https://square.link/u/checkout-41',
        },
      }),
    })

    const reply = createReply()
    const result = await fastify.routes['/:id/square-checkout']({
      params: { id: 41 },
      user: { userId: 7 },
    }, reply)

    expect(reply.statusCode).toBe(200)
    expect(result.checkoutUrl).toBe('https://square.link/u/checkout-41')
    expect(fetch).toHaveBeenCalledWith(
      'https://connect.squareupsandbox.com/v2/online-checkout/payment-links',
      expect.objectContaining({ method: 'POST' }),
    )
    const requestBody = JSON.parse(fetch.mock.calls[0][1].body)
    expect(requestBody.order.line_items[0].base_price_money).toEqual({ amount: 12550, currency: 'USD' })
    expect(requestBody.order.location_id).toBe('sandbox-location')
    expect(requestBody.checkout_options.redirect_url).toBe('https://app.example.test/profile?payment=complete&invoice=INV-041')
    expect(mockDb.run.mock.calls[0][1]).toEqual([41, 'order-41', 'link-41', 'https://square.link/u/checkout-41', 12550])
  })

  it('reuses an existing checkout link and does not create another Square order', async () => {
    const fastify = createFastify()
    await createSquareCheckoutRoute(fastify)
    mockDb.get.mockResolvedValueOnce({
      id: 41,
      amount: '125.50',
      status: 'Pending',
      amount_cents: '12550',
      payment_url: 'https://square.link/u/existing',
    })

    const reply = createReply()
    const result = await fastify.routes['/:id/square-checkout']({
      params: { id: 41 },
      user: { userId: 7 },
    }, reply)

    expect(result.checkoutUrl).toBe('https://square.link/u/existing')
    expect(fetch).not.toHaveBeenCalled()
    expect(mockDb.run).not.toHaveBeenCalled()
  })

  it('rejects unknown, paid, and non-currency invoice amounts without calling Square', async () => {
    const fastify = createFastify()
    await createSquareCheckoutRoute(fastify)

    mockDb.get.mockResolvedValueOnce(null)
    const notFoundReply = createReply()
    await fastify.routes['/:id/square-checkout']({
      params: { id: 41 },
      user: { userId: 7 },
    }, notFoundReply)
    expect(notFoundReply.statusCode).toBe(404)

    mockDb.get.mockResolvedValueOnce({ id: 41, amount: '10.00', status: 'Paid' })
    const paidReply = createReply()
    await fastify.routes['/:id/square-checkout']({
      params: { id: 41 },
      user: { userId: 7 },
    }, paidReply)
    expect(paidReply.statusCode).toBe(409)

    mockDb.get.mockResolvedValueOnce({ id: 41, amount: '10.001', status: 'Pending' })
    const amountReply = createReply()
    await fastify.routes['/:id/square-checkout']({
      params: { id: 41 },
      user: { userId: 7 },
    }, amountReply)
    expect(amountReply.statusCode).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns a configuration error when live deployment is not explicitly configured', async () => {
    const fastify = createFastify()
    await createSquareCheckoutRoute(fastify)
    process.env.NODE_ENV = 'production'
    process.env.SQUARE_ENVIRONMENT = 'sandbox'

    const reply = createReply()
    const result = await fastify.routes['/:id/square-checkout']({
      params: { id: 41 },
      user: { userId: 7 },
    }, reply)

    expect(reply.statusCode).toBe(503)
    expect(result.error).toContain('not configured')
    expect(mockDb.get).not.toHaveBeenCalled()
  })

  it('verifies a Square webhook and only marks a matching paid invoice', async () => {
    const fastify = createFastify()
    await squareWebhookRoute(fastify)
    const event = {
      event_id: 'event-41',
      type: 'payment.updated',
      data: {
        object: {
          payment: {
            status: 'COMPLETED',
            order_id: 'order-41',
            amount_money: { amount: 12550, currency: 'USD' },
          },
        },
      },
    }
    const rawBody = JSON.stringify(event)
    const reply = createReply()
    const result = await fastify.routes['/square']({
      body: event,
      rawBody,
      headers: {
        'x-square-hmacsha256-signature': signWebhook(
          rawBody,
          process.env.SQUARE_WEBHOOK_SIGNATURE_KEY,
          process.env.SQUARE_WEBHOOK_NOTIFICATION_URL,
        ),
      },
    }, reply)

    expect(reply.statusCode).toBe(200)
    expect(result).toEqual({ received: true })
    expect(mockDb.run.mock.calls[0][0]).toContain("i.status IN ('Pending', 'Overdue')")
    expect(mockDb.run.mock.calls[0][1]).toEqual(['event-41', 'payment.updated', 'order-41', 12550, 'USD'])
  })

  it('rejects webhooks with invalid signatures without touching invoices', async () => {
    const fastify = createFastify()
    await squareWebhookRoute(fastify)
    const reply = createReply()
    const result = await fastify.routes['/square']({
      body: {},
      rawBody: '{}',
      headers: { 'x-square-hmacsha256-signature': 'invalid' },
    }, reply)

    expect(reply.statusCode).toBe(403)
    expect(result.error).toContain('Invalid webhook signature')
    expect(mockDb.run).not.toHaveBeenCalled()
  })
})
