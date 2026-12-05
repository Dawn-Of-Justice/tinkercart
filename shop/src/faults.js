// Fault state lives in Redis as keys `fault:<name>` with a TTL, so every process sees the
// same switchboard and a forgotten fault switches itself off.

export const FAULTS = ['workers-stall', 'bad-deploy', 'db-pool-exhausted', 'payments-slow', 'novel-disk-full'];

// Faults whose behaviour exists in the services today. The rest answer 501 until built.
export const IMPLEMENTED = new Set(['workers-stall', 'payments-slow']);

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
