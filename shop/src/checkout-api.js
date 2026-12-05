// checkout-api: takes an order and waits for payment confirmation (contract section 4).
//
// POST /orders writes the order, puts a job on order-queue, and holds the customer on the
// "processing payment" screen until a worker confirms the payment or CHECKOUT_TIMEOUT_MS
// passes. On timeout the customer gets a 504 and workers will skip the abandoned job.
import express from 'express';
import Redis from 'ioredis';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import {
  QUEUE, DONE_CHANNEL, REDIS_URL, DATABASE_URL, LATENCY_BUCKETS,
  client, log, sleep, metricsRoute, registerDbPoolMetrics,
} from './common.js';

const PORT = 8080;
const TIMEOUT_MS = Number(process.env.CHECKOUT_TIMEOUT_MS || 10000);
const DB_POOL_SIZE = Number(process.env.DB_POOL_SIZE || 10);
const SERVICE = 'checkout-api';

const redis = new Redis(REDIS_URL);
const subscriber = new Redis(REDIS_URL);
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: DB_POOL_SIZE });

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
      return;
    } catch (e) {
      log(`waiting for orders-db: ${e.message}`);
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
app.get('/healthz', (_req, res) => res.json({ ok: true }));

app.post('/orders', express.json(), async (req, res) => {
  const started = process.hrtime.bigint();
  // The same id on a retry means "the same order", so a customer tapping Pay twice is not
  // charged twice (idempotency key).
  const orderId = req.get('Idempotency-Key') || req.body?.order_id || `ord_${randomUUID().slice(0, 8)}`;
  const amount = Number.isInteger(req.body?.amount_paise) ? req.body.amount_paise : 49900;

  let status = 200;
  let body;
  let note = '';
  try {
    const { rows } = await pool.query(
      `INSERT INTO orders (id, amount_paise, status) VALUES ($1, $2, 'pending')
       ON CONFLICT (id) DO UPDATE SET attempts = orders.attempts + 1, updated_at = now()
       RETURNING status, attempts`,
      [orderId, amount],
    );
    if (rows[0].status === 'paid') {
      body = { id: orderId, status: 'paid' };
      note = 'already paid';
    } else {
      const jobId = randomUUID();
      const job = JSON.stringify({ jobId, orderId, amount, deadline: Date.now() + TIMEOUT_MS });
      const confirmation = waitForConfirmation(jobId);
      await redis.lpush(QUEUE, job);
      const result = await confirmation;
      if (result === null) {
        // Nobody waits for this job any more. It stays in the queue (so a stall shows as a
        // growing backlog) and workers skip it once they see its deadline has passed, so
        // the queue drains within seconds after a fault stops (contract section 4).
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
    status = 500;
    body = { error: 'internal error' };
    note = e.message;
  }

  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  record('/orders', status, seconds);
  res.status(status).json(body);
  // loadgen marks a customer's second tap on Pay, so the log shows retries.
  const retry = req.get('X-Retry-Attempt') === '1' ? ' retry=1' : '';
  log(`POST /orders ${status} ${Math.round(seconds * 1000)}ms ${note ? note + ' ' : ''}order=${orderId}${retry}`);
});

app.get('/orders/:id', async (req, res) => {
  const started = process.hrtime.bigint();
  let status = 200;
  try {
    const { rows } = await pool.query('SELECT id, amount_paise, status, attempts, created_at, updated_at FROM orders WHERE id = $1', [req.params.id]);
    if (rows.length === 0) {
      status = 404;
      res.status(404).json({ error: 'not found' });
    } else {
      res.json(rows[0]);
    }
  } catch (e) {
    status = 500;
    res.status(500).json({ error: 'internal error' });
  }
  record('/orders/:id', status, Number(process.hrtime.bigint() - started) / 1e9);
});

await initDb();
app.listen(PORT, '0.0.0.0', () => log(`checkout-api listening on :${PORT}, payment confirmation timeout ${TIMEOUT_MS}ms`));
