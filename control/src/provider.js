// payment-provider: the outside payment provider's sandbox (not TinkerCart's code).
//
// Normally answers in ~80-300 ms, declines about 1 in 100 charges (402) and has a rare hiccup
// (503 with Retry-After: 1). The faults change how the provider behaves, the way a real
// provider's bad day would:
//   payments-slow  every charge takes about 5 s
//   workers-stall  the provider is in maintenance for the first few minutes (MAINTENANCE_S):
//                  503 with Retry-After: 3600. It is fine again after that, but workers that
//                  obeyed the Retry-After are still asleep: that is the bug in shop/.
import express from 'express';
import Redis from 'ioredis';
import { REDIS_URL, log, sleep } from './common.js';
import { watchFaults } from './faults.js';

const PORT = 8095;
const FAIL_RATE = Number(process.env.PAYMENTS_FAIL_RATE || 0.01);
const UNAVAILABLE_RATE = Number(process.env.PAYMENTS_UNAVAILABLE_RATE || 0.003);
const MAINTENANCE_S = Number(process.env.PROVIDER_MAINTENANCE_S || 180);
const faults = watchFaults(new Redis(REDIS_URL));

function gauss() {
  let u = 0;
  while (u === 0) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

function latencyMs() {
  if (faults.isActive('payments-slow')) return 4500 + Math.random() * 1500;
  return Math.min(2500, 140 * Math.exp(0.4 * gauss())); // log-normal around 140 ms
}

const app = express();
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.post('/v1/charges', express.json(), async (req, res) => {
  const ref = req.body?.reference || 'unknown';
  if (faults.isActive('workers-stall') && faults.runningFor('workers-stall') < MAINTENANCE_S) {
    await sleep(40 + Math.random() * 60);
    res.set('Retry-After', '3600').status(503).json({ error: { code: 'maintenance', message: 'scheduled maintenance: charges are paused' } });
    return;
  }
  const ms = latencyMs();
  await sleep(ms);
  const roll = Math.random();
  if (roll < FAIL_RATE) return res.status(402).json({ error: { code: 'card_declined', message: 'issuer declined' } });
  if (roll < FAIL_RATE + UNAVAILABLE_RATE) {
    return res.set('Retry-After', '1').status(503).json({ error: { code: 'unavailable', message: 'temporarily unavailable' } });
  }
  res.json({ id: `ch_${Math.random().toString(36).slice(2, 10)}`, reference: ref, status: 'succeeded' });
});

app.listen(PORT, '0.0.0.0', () => log(`payment-provider sandbox listening on :${PORT}`));
