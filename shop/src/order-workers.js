// order-workers: take a job from order-queue, charge it through payments-gateway, mark the
// order paid, and tell checkout-api the payment is confirmed.
//
// When the provider answers 503 with Retry-After, the worker waits that long and tries the
// charge once more (provider client v7, "retry once on provider 503").
import express from 'express';
import Redis from 'ioredis';
import pg from 'pg';
import {
  QUEUE, DONE_CHANNEL, REDIS_URL, DATABASE_URL, LATENCY_BUCKETS,
  client, createLogger, sleep, metricsRoute, registerDbPoolMetrics,
} from './common.js';

const METRICS_PORT = 9101;
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY || 4);
const DB_POOL_SIZE = Number(process.env.WORKER_DB_POOL_SIZE || 5);
const PAYMENTS_URL = process.env.PAYMENTS_URL || 'http://payments-gateway:8090';
const SERVICE = 'order-workers';
const log = createLogger(SERVICE);

const publisher = new Redis(REDIS_URL);
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: DB_POOL_SIZE });
pool.on('error', (e) => log.error('idle database connection failed', {}, e));

// ---- metrics (names fixed by the contract) ----
const processed = new client.Counter({
  name: 'worker_jobs_processed_total',
  help: 'Jobs finished by order-workers (paid or failed)',
  labelNames: ['service'],
});
processed.inc({ service: SERVICE }, 0); // exist from the start, so rate() is 0, not missing
const dropped = new client.Counter({
  name: 'worker_jobs_dropped_total',
  help: 'Jobs skipped because checkout had already given up on them',
  labelNames: ['service'],
});
dropped.inc({ service: SERVICE }, 0);
const active = new client.Gauge({
  name: 'worker_active',
  help: 'Workers alive',
  labelNames: ['service'],
});
const paymentsDuration = new client.Histogram({
  name: 'payments_request_duration_seconds',
  help: 'Latency of calls to the payment provider',
  labelNames: ['service', 'outcome'],
  buckets: LATENCY_BUCKETS,
});
registerDbPoolMetrics(pool, DB_POOL_SIZE, SERVICE);

async function callGateway(job) {
  const started = process.hrtime.bigint();
  let result = { ok: false, declined: false, error: undefined, retryAfter: 0 };
  let outcome = 'error';
  try {
    const res = await fetch(`${PAYMENTS_URL}/charge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: job.orderId, amount_paise: job.amount }),
      signal: AbortSignal.timeout(30000),
    });
    if (res.ok) {
      result.ok = true;
      outcome = 'ok';
    } else {
      const body = await res.json().catch(() => ({}));
      result.declined = res.status === 402; // the bank said no: the provider itself is fine
      if (result.declined) outcome = 'declined';
      result.error = body.error || `payment gateway ${res.status}`;
      if (res.status === 503) result.retryAfter = Number(res.headers.get('retry-after')) || 0;
    }
  } catch (e) {
    result.error = e.name === 'TimeoutError' ? 'payment gateway timeout' : 'payment gateway unreachable';
  }
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  paymentsDuration.observe({ service: 'payments-gateway', outcome }, seconds);
  return { ...result, seconds };
}

async function charge(job, worker) {
  let result = await callGateway(job);
  if (!result.ok && result.retryAfter > 0) {
    log.warn('payment provider unavailable, retrying after Retry-After', {
      order: job.orderId, worker, retry_after_s: result.retryAfter, error: result.error,
    });
    await sleep(result.retryAfter * 1000);
    result = await callGateway(job);
  }
  return result;
}

async function handle(job, worker) {
  const { ok, declined, error, seconds } = await charge(job, worker);
  try {
    await pool.query('UPDATE orders SET status = $2, updated_at = now() WHERE id = $1', [job.orderId, ok ? 'paid' : 'failed']);
  } catch (e) {
    log.error('db update failed', { order: job.orderId, worker, charged: ok }, e);
  }
  processed.inc({ service: SERVICE });
  await publisher.publish(DONE_CHANNEL, JSON.stringify({ jobId: job.jobId, ok, declined, error }));
  const fields = { order: job.orderId, worker, payments_ms: Math.round(seconds * 1000), error };
  if (ok || declined) log.info(`job ${ok ? 'paid' : 'declined'}`, fields);
  else log.warn('job failed', fields);
}

// Skipped jobs come in bursts of thousands after a stall: log a count, not one line each.
let skippedSinceLog = 0;
setInterval(() => {
  if (skippedSinceLog > 0) {
    log.info('skipped abandoned jobs (checkout already gave up on them)', { count: skippedSinceLog });
    skippedSinceLog = 0;
  }
}, 5000).unref();

async function workerLoop(n) {
  const conn = new Redis(REDIS_URL); // BRPOP blocks, so each worker has its own connection
  for (;;) {
    let item;
    try {
      item = await conn.brpop(QUEUE, 1);
    } catch (e) {
      log.error('queue read failed', { worker: n }, e);
      await sleep(1000);
      continue;
    }
    if (!item) continue;
    let job;
    try { job = JSON.parse(item[1]); } catch { continue; }
    if (Date.now() > job.deadline) {
      // The customer was already told 504; charging now would bill an abandoned order.
      dropped.inc({ service: SERVICE });
      skippedSinceLog++;
      continue;
    }
    await handle(job, n);
  }
}

const app = express();
metricsRoute(app);
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.listen(METRICS_PORT, '0.0.0.0', () => log.info('started', { workers: CONCURRENCY, metrics_port: METRICS_PORT }));

active.set({ service: SERVICE }, CONCURRENCY);
for (let i = 1; i <= CONCURRENCY; i++) workerLoop(i);
