// Is a fixable fault's bug still in a copy of shop/src? Runs the real function with fakes, in a
// second or less, without the database or the network.
//   node src/repro.mjs <fault> <path to shop/src>
// Exit 0: the bug is there. 1: it is fixed. 2: cannot tell (missing file, changed signature).
// Used by admin.js on Start (on the deployed code) and by tools/vm-autodeploy.py to find the
// commit that fixed it.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const [fault, dir] = process.argv.slice(2);
const mod = (file) => import(pathToFileURL(path.join(dir, file)).href);
const quiet = { info() {}, warn() {}, error() {} };
setTimeout(() => process.exit(2), 4000).unref();

const CHECKS = {
  // v2 pricing must not crash for the regions not migrated yet.
  async 'bad-deploy'() {
    const { priceOrder } = await mod('pricing-rules.js');
    for (const region of ['east', 'north-east', 'central']) {
      try {
        const p = priceOrder({ id: 'repro', amount_paise: 29900, delivery: { region } }, 'v2');
        if (!Number.isFinite(p?.total_paise)) return 0;
      } catch {
        return 0;
      }
    }
    return 1;
  },

  // The export must not hold a whole 10-connection pool at once.
  async 'db-pool-exhausted'() {
    const { ordersByRegion } = await mod('exports.js');
    const SIZE = 10;
    let held = 0;
    let peak = 0;
    const query = async () => { await new Promise((r) => setTimeout(r, 2)); return { rows: [{ orders: 0, paise: 0 }] }; };
    const pool = {
      async connect() { held++; peak = Math.max(peak, held); return { query, release() { held--; } }; },
      query,
    };
    await ordersByRegion(pool, quiet, { days: 2, throttleMs: 0, requestedBy: 'repro' });
    return peak >= SIZE ? 0 : 1;
  },

  // A worker must not wait an hour because the provider said Retry-After: 3600.
  async 'workers-stall'() {
    const { chargeWithRetry } = await mod('payment-retry.js');
    let calls = 0;
    let longest = 0;
    const callGateway = async () => (++calls === 1 ? { ok: false, retryAfter: 3600, error: 'maintenance' } : { ok: true });
    await chargeWithRetry(callGateway, { orderId: 'repro' }, {
      sleep: async (ms) => { longest = Math.max(longest, ms); }, log: quiet, worker: 1,
    });
    return longest >= 10 * 60 * 1000 ? 0 : 1;
  },
};

try {
  if (!CHECKS[fault] || !dir) process.exit(2);
  process.exit(await CHECKS[fault]());
} catch {
  process.exit(2);
}
