// Shared helpers for every TinkerCart process.
import client from 'prom-client';

export const QUEUE = 'orders:queue';
export const DONE_CHANNEL = 'orders:done';

export const REDIS_URL = process.env.REDIS_URL || 'redis://order-queue:6379';
export const DATABASE_URL = process.env.DATABASE_URL || 'postgres://tinkercart:tinkercart@orders-db:5432/orders';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One line per event, UTC, minute-and-second stamps like a real service log.
export function log(msg) {
  console.log(`${new Date().toISOString().replace(/\.\d+Z$/, 'Z')} ${msg}`);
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
