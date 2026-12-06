// Fault state lives in Redis as keys `fault:<name>` (control side only: shop/ never reads
// them). A fault stays on until it is stopped (a start may ask for a TTL instead). agent.js and
// provider.js turn a key into a real cause in the shop.

export const FAULTS = ['workers-stall', 'bad-deploy', 'db-pool-exhausted', 'payments-slow', 'novel-disk-full'];

// Faults whose behaviour exists in the services (all five since 2026-12-06).
export const IMPLEMENTED = new Set(FAULTS);

export const faultKey = (name) => `fault:${name}`;

// Faults whose root cause is a bug in shop/: they also end by themselves when a fix is deployed
// (agent.js). On Start, if the bug is no longer in the deployed code (repro.mjs), the deployer
// reverts the commit that fixed it (tools/vm-autodeploy.py), so every run breaks the same way.
export const FIXABLE = new Set(['bad-deploy', 'db-pool-exhausted', 'workers-stall']);
export const lastKey = (name) => `fault:last:${name}`;   // hash: how the last run ended
export const runKey = (name) => `fault:run:${name}`;     // hash: the deployed commit when it started
export const confirmingKey = (name) => `fault:confirming:${name}`; // hash: a new deploy being checked
export const DEPLOY_COMMIT = 'deploy:commit';           // set by the deployer after each deploy
export const DEPLOY_SUBJECT = 'deploy:subject';
export const DEPLOY_SHOP_COMMIT = 'deploy:shop-commit'; // the last deploy that changed shop/ code
export const RESTORES = 'demo:restore';                 // faults whose bug the deployer must restore
export const restoringKey = (name) => `fault:restoring:${name}`; // hash: a restore in progress
export const baselineKey = (name) => `bug:baseline:${name}`;     // a deployed commit with the bug

// Polls Redis once a second and answers isActive(name) from memory, so hot paths never wait.
export function watchFaults(redis) {
  let active = new Set();
  let started = {};
  async function poll() {
    try {
      const values = await redis.mget(FAULTS.map(faultKey));
      active = new Set(FAULTS.filter((_, i) => values[i] !== null));
      started = {};
      values.forEach((v, i) => { try { if (v) started[FAULTS[i]] = Date.parse(JSON.parse(v).started_at) || Date.now(); } catch { started[FAULTS[i]] = Date.now(); } });
    } catch {
      // Keep the last known state if Redis blips.
    }
  }
  poll();
  setInterval(poll, 1000).unref();
  return {
    isActive: (name) => active.has(name),
    // Seconds since the fault started (0 if it is not on).
    runningFor: (name) => (active.has(name) ? (Date.now() - (started[name] || Date.now())) / 1000 : 0),
  };
}
