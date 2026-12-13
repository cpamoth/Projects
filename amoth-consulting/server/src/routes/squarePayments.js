import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getDb } from '../database/db.js';
import { authMiddleware } from '../middleware/auth.js';

const squareApiVersion = process.env.SQUARE_API_VERSION || '2025-10-16';

function getSquareConfig() {
  const {
    SQUARE_ACCESS_TOKEN,
    SQUARE_LOCATION_ID,
    SQUARE_WEBHOOK_SIGNATURE_KEY,
    SQUARE_WEBHOOK_NOTIFICATION_URL
  } = process.env;
  const environment = process.env.SQUARE_ENVIRONMENT || 'sandbox';

  if (!SQUARE_ACCESS_TOKEN || !SQUARE_LOCATION_ID ||
      !SQUARE_WEBHOOK_SIGNATURE_KEY || !SQUARE_WEBHOOK_NOTIFICATION_URL ||
      !['sandbox', 'production'].includes(environment) ||
      (process.env.NODE_ENV === 'production' &&
        (environment !== 'production' || !SQUARE_WEBHOOK_NOTIFICATION_URL.startsWith('https://')))) {
    const error = new Error('Square payments are not configured.');
    error.code = 'SQUARE_CONFIGURATION';
    throw error;
  }

  return {
    accessToken: SQUARE_ACCESS_TOKEN,
    locationId: SQUARE_LOCATION_ID,
    apiUrl: environment === 'production'
      ? 'https://connect.squareup.com'
      : 'https://connect.squareupsandbox.com'
  };
}

function toCents(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.round(value * 100))) {
    return null;
  }

  const cents = Math.round(value * 100);
  return Math.abs(value * 100 - cents) < 0.000001 ? cents : null;
}

function squareIdempotencyKey(invoiceId, amountCents) {
  const digest = createHash('sha256')
    .update(`invoice:${invoiceId}:${amountCents}:USD`)
    .digest('hex')
    .slice(0, 32);
  return `invoice-${digest}`;
}

async function createSquarePaymentLink({ invoice, amountCents, successUrl, config }) {
  const payload = {
    idempotency_key: squareIdempotencyKey(invoice.id, amountCents),
    order: {
      location_id: config.locationId,
      reference_id: String(invoice.id),
      line_items: [{
        name: `Invoice ${invoice.invoiceNumber}`,
        quantity: '1',
        base_price_money: { amount: amountCents, currency: 'USD' },
        ...(invoice.description ? { note: invoice.description } : {})
      }]
    },
    checkout_options: {
      redirect_url: successUrl,
      allow_tipping: false
    },
    ...(invoice.email ? { pre_populated_data: { buyer_email: invoice.email } } : {})
  };

  const response = await fetch(`${config.apiUrl}/v2/online-checkout/payment-links`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      'Content-Type': 'application/json',
      'Square-Version': squareApiVersion
    },
    body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Square checkout request failed with status ${response.status}`);
  }

  const link = result.payment_link;
  if (!link?.id || !link?.order_id || !link?.url) {
    throw new Error('Square returned an incomplete payment link.');
  }

  const checkoutUrl = new URL(link.url);
  if (checkoutUrl.protocol !== 'https:' ||
      !['square.link', 'checkout.square.site'].includes(checkoutUrl.hostname)) {
    throw new Error('Square returned an invalid checkout URL.');
  }

  return { link, url: checkoutUrl.toString() };
}

export function verifySquareWebhookSignature(rawBody, signature, signatureKey, notificationUrl) {
  if (!rawBody || !signature || !signatureKey || !notificationUrl) return false;

  const expected = createHmac('sha256', signatureKey)
    .update(notificationUrl)
    .update(rawBody)
    .digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64');
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createSquareCheckoutRoute(fastify) {
  fastify.post('/:id/square-checkout', {
    onRequest: [authMiddleware],
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: { id: { type: 'integer', minimum: 1 } }
      }
    }
  }, async (request, reply) => {
    try {
      const config = getSquareConfig();
      const invoice = await getDb().get(
        `SELECT i.id, i.invoiceNumber, i.amount, i.description, i.status, u.email,
                c.square_order_id, c.payment_link_id, c.payment_url, c.amount_cents
         FROM invoices i
         JOIN users u ON u.id = i.userId
         LEFT JOIN square_invoice_checkouts c ON c.invoice_id = i.id
         WHERE i.id = ? AND i.userId = ?`,
        [request.params.id, request.user.userId]
      );

      if (!invoice) {
        return reply.status(404).send({ error: 'Invoice not found' });
      }
      if (!['Pending', 'Overdue'].includes(invoice.status)) {
        return reply.status(409).send({ error: 'This invoice is not available for payment.' });
      }
      const amountCents = toCents(invoice.amount);
      if (amountCents === null) {
        return reply.status(400).send({ error: 'Invoice amount must be a positive USD amount with up to two decimals.' });
      }

      if (invoice.payment_url && Number(invoice.amount_cents) === amountCents) {
        return reply.send({ checkoutUrl: invoice.payment_url });
      }

      const frontendUrl = process.env.FRONTEND_URL;
      if (!frontendUrl) {
        const error = new Error('FRONTEND_URL is not configured.');
        error.code = 'SQUARE_CONFIGURATION';
        throw error;
      }

      const redirectUrl = new URL('/profile', frontendUrl);
      redirectUrl.searchParams.set('payment', 'complete');
      redirectUrl.searchParams.set('invoice', String(invoice.invoiceNumber));

      const { link, url } = await createSquarePaymentLink({
        invoice,
        amountCents,
        successUrl: redirectUrl.toString(),
        config
      });

      await getDb().run(
        `INSERT INTO square_invoice_checkouts
           (invoice_id, square_order_id, payment_link_id, payment_url, amount_cents, currency)
         VALUES (?, ?, ?, ?, ?, 'USD')
         ON CONFLICT (invoice_id) DO UPDATE SET
           square_order_id = EXCLUDED.square_order_id,
           payment_link_id = EXCLUDED.payment_link_id,
           payment_url = EXCLUDED.payment_url,
           amount_cents = EXCLUDED.amount_cents,
           currency = EXCLUDED.currency,
           created_at = CURRENT_TIMESTAMP
         RETURNING invoice_id AS id`,
        [invoice.id, link.order_id, link.id, url, amountCents]
      );

      return reply.send({ checkoutUrl: url });
    } catch (error) {
      if (error.code === 'SQUARE_CONFIGURATION') {
        return reply.status(503).send({ error: 'Square checkout is not configured. Please contact support.' });
      }
      fastify.log?.error({ message: error.message }, 'Unable to create Square checkout');
      return reply.status(502).send({ error: 'Unable to start checkout. Please try again later.' });
    }
  });
}

export async function squareWebhookRoute(fastify) {
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    request.rawBody = body;
    try {
      done(null, JSON.parse(body));
    } catch (error) {
      error.statusCode = 400;
      done(error);
    }
  });

  fastify.post('/square', async (request, reply) => {
    const signatureKey = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
    const notificationUrl = process.env.SQUARE_WEBHOOK_NOTIFICATION_URL;
    const signature = request.headers['x-square-hmacsha256-signature'];
    if (!verifySquareWebhookSignature(request.rawBody, signature, signatureKey, notificationUrl)) {
      return reply.status(403).send({ error: 'Invalid webhook signature' });
    }

    const event = request.body;
    const payment = event?.data?.object?.payment;
    if (event?.type !== 'payment.updated' || payment?.status !== 'COMPLETED' ||
        !event.event_id || !payment.order_id || !payment.amount_money) {
      return reply.send({ received: true });
    }

    try {
      await getDb().run(
        `WITH claimed_event AS (
           INSERT INTO square_webhook_events (event_id, event_type)
           VALUES (?, ?)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id
         ),
         matched_checkout AS (
           SELECT invoice_id, amount_cents, currency
           FROM square_invoice_checkouts
           WHERE square_order_id = ?
         ),
         updated_invoice AS (
           UPDATE invoices i
           SET status = 'Paid', updatedAt = CURRENT_TIMESTAMP
           FROM matched_checkout c, claimed_event e
           WHERE i.id = c.invoice_id
             AND i.status IN ('Pending', 'Overdue')
             AND c.amount_cents = ?
             AND c.currency = ?
           RETURNING i.id
         )
         SELECT id FROM updated_invoice`,
        [
          event.event_id,
          event.type,
          payment.order_id,
          payment.amount_money.amount,
          payment.amount_money.currency
        ]
      );
      return reply.send({ received: true });
    } catch (error) {
      fastify.log?.error({ message: error.message }, 'Unable to process Square webhook');
      return reply.status(500).send({ error: 'Unable to process payment notification' });
    }
  });
}
