// Helpers for the control side (fault panel, agent, payment provider, loadgen). Not part of the
// shop: TinkerCart's own code lives in shop/.
export const REDIS_URL = process.env.REDIS_URL || 'redis://order-queue:6379';
export const DATABASE_URL = process.env.DATABASE_URL || 'postgres://tinkercart:tinkercart@orders-db:5432/orders';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function log(msg) {
  console.log(`${new Date().toISOString().replace(/\.\d+Z$/, 'Z')} ${msg}`);
}
