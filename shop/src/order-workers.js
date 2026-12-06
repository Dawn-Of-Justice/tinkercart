// order-workers: take a job from order-queue, charge it through payments-gateway, mark the
// order paid, and tell checkout-api the payment is confirmed.
//
// Fault `workers-stall`: the workers hang. The process stays up (worker_active does not
// drop) but no job is taken, so the queue grows and checkout times out.
// Fault `novel-disk-full`: orders-db cannot write, so marking an order paid fails (the charge
// already went through: the order stays pending although the customer paid).
import express from 'express';
import Redis from 'ioredis';
import pg from 'pg';
import {
  QUEUE, DONE_CHANNEL, REDIS_URL, DATABASE_URL, LATENCY_BUCKETS,
  client, log, sleep, metricsRoute, registerDbPoolMetrics,
} from './common.js';
import { watchFaults } from './faults.js';

const METRICS_PORT = 9101;
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY || 4);
const DB_POOL_SIZE = Number(process.env.WORKER_DB_POOL_SIZE || 5);
const PAYMENTS_URL = process.env.PAYMENTS_URL || 'http://payments-gateway:8090';
const SERVICE = 'order-workers';

const publisher = new Redis(REDIS_URL);
const faults = watchFaults(new Redis(REDIS_URL));
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: DB_POOL_SIZE });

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

async function charge(job) {
  const started = process.hrtime.bigint();
  let ok = false;
  let declined = false;
  let error;
  let outcome = 'error';
  try {
    const res = await fetch(`${PAYMENTS_URL}/charge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: job.orderId, amount_paise: job.amount }),
      signal: AbortSignal.timeout(30000),
    });
    if (res.ok) {
      ok = true;
      outcome = 'ok';
    } else {
      const body = await res.json().catch(() => ({}));
      declined = res.status === 402; // the bank said no: the provider itself is fine
      if (declined) outcome = 'declined';
      error = body.error || `payment gateway ${res.status}`;
    }
  } catch (e) {
    error = e.name === 'TimeoutError' ? 'payment gateway timeout' : 'payment gateway unreachable';
  }
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  paymentsDuration.observe({ service: 'payments-gateway', outcome }, seconds);
  return { ok, declined, error, seconds };
}

async function handle(job) {
  const { ok, declined, error, seconds } = await charge(job);
  try {
    if (faults.isActive('novel-disk-full')) throw new Error('could not extend file "base/16384/16391": No space left on device');
    await pool.query('UPDATE orders SET status = $2, updated_at = now() WHERE id = $1', [job.orderId, ok ? 'paid' : 'failed']);
  } catch (e) {
    log(`db update failed order=${job.orderId}: ${e.message}`);
  }
  processed.inc({ service: SERVICE });
  await publisher.publish(DONE_CHANNEL, JSON.stringify({ jobId: job.jobId, ok, declined, error }));
  log(`job ${ok ? 'paid' : 'failed'} payments=${Math.round(seconds * 1000)}ms ${error ? error + ' ' : ''}order=${job.orderId}`);
}

// Skipped jobs come in bursts of thousands after a stall: log a count, not one line each.
let skippedSinceLog = 0;
setInterval(() => {
  if (skippedSinceLog > 0) {
    log(`skipped ${skippedSinceLog} abandoned jobs (checkout already gave up on them)`);
    skippedSinceLog = 0;
  }
}, 5000).unref();

async function workerLoop(n) {
  const conn = new Redis(REDIS_URL); // BRPOP blocks, so each worker has its own connection
  for (;;) {
    if (faults.isActive('workers-stall')) {
      // Hung: alive, holding no job, logging nothing.
      await sleep(500);
      continue;
    }
    let item;
    try {
      item = await conn.brpop(QUEUE, 1);
    } catch (e) {
      log(`worker ${n}: queue error ${e.message}`);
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
    await handle(job);
  }
}

const app = express();
metricsRoute(app);
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.listen(METRICS_PORT, '0.0.0.0', () => log(`order-workers: ${CONCURRENCY} workers, metrics on :${METRICS_PORT}`));

active.set({ service: SERVICE }, CONCURRENCY);
for (let i = 1; i <= CONCURRENCY; i++) workerLoop(i);
