// Shared helpers for every TinkerCart process.
import client from 'prom-client';

export const QUEUE = 'orders:queue';
export const DONE_CHANNEL = 'orders:done';

export const REDIS_URL = process.env.REDIS_URL || 'redis://order-queue:6379';
export const DATABASE_URL = process.env.DATABASE_URL || 'postgres://tinkercart:tinkercart@orders-db:5432/orders';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Service logs: one line per event,
//   <UTC time> <LEVEL> <service> <message> key=value ...
// Errors add error="..." and the first frames of the stack (at="frame < frame < ..."), on the
// same line, so a log search returns the whole story in one entry.
const quote = (v) => {
  const t = String(v);
  return /^[\w.:/@+-]+$/.test(t) ? t : JSON.stringify(t);
};

function frames(err) {
  return String(err?.stack || '')
    .split('\n')
    .slice(1)
    .map((l) => l.trim().replace(/^at /, ''))
    .filter((l) => l && !l.includes('node:internal') && !l.includes('node_modules'))
    .slice(0, 4)
    .join(' < ');
}

export function createLogger(service) {
  const write = (level, msg, fields = {}, err) => {
    const parts = [new Date().toISOString(), level.padEnd(5), service, msg];
    for (const [k, v] of Object.entries(fields || {})) {
      if (v !== undefined && v !== null && v !== '') parts.push(`${k}=${quote(v)}`);
    }
    if (err) {
      parts.push(`error=${quote(`${err.name || 'Error'}: ${err.message}`)}`);
      const at = frames(err);
      if (at) parts.push(`at=${quote(at)}`);
    }
    (level === 'ERROR' || level === 'WARN' ? console.error : console.log)(parts.join(' '));
  };
  return {
    info: (msg, fields) => write('INFO', msg, fields),
    warn: (msg, fields, err) => write('WARN', msg, fields, err),
    error: (msg, fields, err) => write('ERROR', msg, fields, err),
  };
}

// Latency buckets from healthy (tens of ms) up past the 10 s checkout timeout. The 10.5 edge
// keeps timed-out requests (10.0x s) from being smeared up to 15 s by histogram_quantile.
export const LATENCY_BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 8, 10, 10.5, 15, 30];

// db_pool_in_use and db_pool_size for a pg.Pool (contract section 4). `client` says which
// process holds the pool, since both checkout-api and order-workers talk to orders-db.
export function registerDbPoolMetrics(pool, size, clientName) {
  new client.Gauge({
    name: 'db_pool_in_use',
    help: 'Database connections currently checked out',
    labelNames: ['service', 'client'],
    collect() {
      this.set({ service: 'orders-db', client: clientName }, pool.totalCount - pool.idleCount);
    },
  });
  new client.Gauge({
    name: 'db_pool_size',
    help: 'Maximum database connections in the pool',
    labelNames: ['service', 'client'],
    collect() {
      this.set({ service: 'orders-db', client: clientName }, size);
    },
  });
}

// Mount GET /metrics on an express app.
export function metricsRoute(app) {
  app.get('/metrics', async (_req, res) => {
    try {
      res.set('Content-Type', client.register.contentType);
      res.end(await client.register.metrics());
    } catch (e) {
      res.status(500).end(String(e));
    }
  });
}

export { client };
