// checkout-api: takes an order and waits for payment confirmation (contract section 4).
//
// POST /orders prices the order, writes it, puts a job on order-queue, and holds the customer
// on the "processing payment" screen until a worker confirms the payment or
// CHECKOUT_TIMEOUT_MS passes. On timeout the customer gets a 504 and workers skip the
// abandoned job.
//
// POST /internal/exports/orders-by-region serves the support dashboard's export (exports.js).
import express from 'express';
import Redis from 'ioredis';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import {
  QUEUE, DONE_CHANNEL, REDIS_URL, DATABASE_URL, LATENCY_BUCKETS,
  client, createLogger, sleep, metricsRoute, registerDbPoolMetrics,
} from './common.js';
import { watchReleaseConfig } from './release-config.js';
import { priceOrder } from './pricing-rules.js';
import { ordersByRegion } from './exports.js';

const PORT = 8080;
const TIMEOUT_MS = Number(process.env.CHECKOUT_TIMEOUT_MS || 10000);
const DB_POOL_SIZE = Number(process.env.DB_POOL_SIZE || 10);
const SERVICE = 'checkout-api';
const log = createLogger(SERVICE);

const redis = new Redis(REDIS_URL);
const subscriber = new Redis(REDIS_URL);
const release = watchReleaseConfig(new Redis(REDIS_URL), SERVICE, log, { release: 'v41', pricing_rules_client: 'v1' });
// connectionTimeoutMillis: waiting for a free connection gives up with the checkout timeout,
// so an exhausted pool shows as slow, then timed-out, checkouts.
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: DB_POOL_SIZE, connectionTimeoutMillis: TIMEOUT_MS });
pool.on('error', (e) => log.error('idle database connection failed', {}, e));

// ---- metrics (names fixed by the contract) ----
const duration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Request latency',
  labelNames: ['service', 'route', 'status'],
  buckets: LATENCY_BUCKETS,
});
const requests = new client.Counter({
  name: 'http_requests_total',
  help: 'Requests by status code',
  labelNames: ['service', 'route', 'status'],
});
new client.Gauge({
  name: 'queue_depth',
  help: 'Jobs waiting in order-queue',
  labelNames: ['service'],
  async collect() {
    try {
      this.set({ service: 'order-queue' }, await redis.llen(QUEUE));
    } catch {
      // Leave the last value if Redis is unreachable.
    }
  },
});
registerDbPoolMetrics(pool, DB_POOL_SIZE, SERVICE);

// ---- payment confirmations from workers ----
const waiting = new Map(); // jobId -> resolve(result)
await subscriber.subscribe(DONE_CHANNEL);
subscriber.on('message', (_channel, message) => {
  let result;
  try { result = JSON.parse(message); } catch { return; }
  const resolve = waiting.get(result.jobId);
  if (resolve) {
    waiting.delete(result.jobId);
    resolve(result);
  }
});

function waitForConfirmation(jobId) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(jobId);
      resolve(null);
    }, TIMEOUT_MS);
    waiting.set(jobId, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
}

async function initDb() {
  for (;;) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS orders (
          id           TEXT PRIMARY KEY,
          amount_paise INTEGER NOT NULL,
          status       TEXT NOT NULL,
          attempts     INTEGER NOT NULL DEFAULT 1,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS region TEXT');
      // Audit trail (ORD-87): one row per order event, never updated or deleted.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS order_events (
          id         BIGSERIAL PRIMARY KEY,
          order_id   TEXT NOT NULL,
          event      TEXT NOT NULL,
          region     TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      return;
    } catch (e) {
      log.warn('waiting for orders-db', {}, e);
      await sleep(2000);
    }
  }
}

function record(route, status, seconds) {
  const labels = { service: SERVICE, route, status: String(status) };
  duration.observe(labels, seconds);
  requests.inc(labels);
}

// ---- HTTP ----
const app = express();
metricsRoute(app);
app.get('/healthz', (_req, res) => res.json({ ok: true, release: release.get('release') }));

app.post('/orders', express.json(), async (req, res) => {
  const started = process.hrtime.bigint();
  // The same id on a retry means "the same order", so a customer tapping Pay twice is not
  // charged twice (idempotency key).
  const orderId = req.get('Idempotency-Key') || req.body?.order_id || `ord_${randomUUID().slice(0, 8)}`;
  const amount = Number.isInteger(req.body?.amount_paise) ? req.body.amount_paise : 49900;
  const order = { id: orderId, amount_paise: amount, delivery: req.body?.delivery || {} };
  const region = order.delivery.region;

  let status = 200;
  let body;
  let note = '';
  let failure;
  try {
    const price = priceOrder(order, release.get('pricing_rules_client'));
    const { rows } = await pool.query(
      `WITH o AS (
         INSERT INTO orders (id, amount_paise, status, region) VALUES ($1, $2, 'pending', $3)
         ON CONFLICT (id) DO UPDATE SET attempts = orders.attempts + 1, updated_at = now()
         RETURNING id, status, attempts
       ), ev AS (
         INSERT INTO order_events (order_id, event, region)
         SELECT id, CASE WHEN attempts = 1 THEN 'created' ELSE 'retried' END, $3 FROM o
       )
       SELECT status, attempts FROM o`,
      [orderId, price.total_paise, region || null],
    );
    if (rows[0].status === 'paid') {
      body = { id: orderId, status: 'paid' };
      note = 'already paid';
    } else {
      const jobId = randomUUID();
      const job = JSON.stringify({ jobId, orderId, amount: price.total_paise, deadline: Date.now() + TIMEOUT_MS });
      const confirmation = waitForConfirmation(jobId);
      await redis.lpush(QUEUE, job);
      const result = await confirmation;
      if (result === null) {
        // Nobody waits for this job any more. It stays in the queue (so a stall shows as a
        // growing backlog) and workers skip it once they see its deadline has passed, so
        // the queue drains within seconds after the cause goes away (contract section 4).
        status = 504;
        body = { id: orderId, status: 'pending', error: 'payment confirmation timeout' };
        note = 'payment confirmation timeout';
      } else if (result.ok) {
        body = { id: orderId, status: 'paid' };
      } else {
        // Declined by the bank: the customer's problem, 402. Anything else: our upstream, 502.
        status = result.declined ? 402 : 502;
        body = { id: orderId, status: 'failed', error: result.error || 'payment failed' };
        note = result.error || 'payment failed';
      }
    }
  } catch (e) {
    if (/timeout exceeded when trying to connect/i.test(e.message)) {
      // No free database connection within the checkout timeout.
      status = 504;
      body = { id: orderId, status: 'pending', error: 'database connection timeout' };
      note = 'orders-db connection timeout (pool exhausted)';
    } else {
      status = 500;
      body = { error: 'internal error' };
      failure = e;
    }
  }

  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  record('/orders', status, seconds);
  res.status(status).json(body);
  const fields = {
    order: orderId,
    region,
    note: note || undefined,
    retry: req.get('X-Retry-Attempt') === '1' ? 1 : undefined,
    release: failure ? release.get('release') : undefined,
  };
  const msg = `POST /orders ${status} ${Math.round(seconds * 1000)}ms`;
  if (failure) log.error(msg, fields, failure);
  else if (status >= 500) log.warn(msg, fields);
  else log.info(msg, fields);
});

app.get('/orders/:id', async (req, res) => {
  const started = process.hrtime.bigint();
  let status = 200;
  try {
    const { rows } = await pool.query('SELECT id, amount_paise, status, attempts, region, created_at, updated_at FROM orders WHERE id = $1', [req.params.id]);
    if (rows.length === 0) {
      status = 404;
      res.status(404).json({ error: 'not found' });
    } else {
      res.json(rows[0]);
    }
  } catch (e) {
    status = 500;
    res.status(500).json({ error: 'internal error' });
    log.error(`GET /orders/${req.params.id} 500`, {}, e);
  }
  record('/orders/:id', status, Number(process.hrtime.bigint() - started) / 1e9);
});

// The support dashboard's "Orders by region" download.
app.post('/internal/exports/orders-by-region', express.json(), async (req, res) => {
  try {
    const regions = await ordersByRegion(pool, log, {
      days: Number(req.body?.days) || 30,
      requestedBy: req.get('X-Requested-By') || 'unknown',
    });
    res.json({ ok: true, regions });
  } catch (e) {
    log.error('export orders_by_region failed', {}, e);
    res.status(500).json({ ok: false, error: 'export failed' });
  }
});

await initDb();
app.listen(PORT, '0.0.0.0', () => log.info(`listening on :${PORT}`, { payment_confirmation_timeout_ms: TIMEOUT_MS, pool_size: DB_POOL_SIZE }));
