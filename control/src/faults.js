// Fault state lives in Redis as keys `fault:<name>` (control side only: shop/ never reads
// them). A fault stays on until it is stopped (a start may ask for a TTL instead). agent.js and
// provider.js turn a key into a real cause in the shop.

export const FAULTS = ['workers-stall', 'bad-deploy', 'db-pool-exhausted', 'payments-slow', 'novel-disk-full'];

// Faults whose behaviour exists in the services (all five since 2026-12-06).
export const IMPLEMENTED = new Set(FAULTS);

export const faultKey = (name) => `fault:${name}`;

// Polls Redis once a second and answers isActive(name) from memory, so hot paths never wait.
export function watchFaults(redis) {
  let active = new Set();
  async function poll() {
    try {
      const values = await redis.mget(FAULTS.map(faultKey));
      active = new Set(FAULTS.filter((_, i) => values[i] !== null));
    } catch {
      // Keep the last known state if Redis blips.
    }
  }
  poll();
  setInterval(poll, 1000).unref();
  return { isActive: (name) => active.has(name) };
}
