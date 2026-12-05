// payments-gateway: a stand-in for the outside payment provider.
// Usually answers in ~80-300 ms, declines about 1 in 100 charges and has a rare hiccup.
// Fault `payments-slow`: every charge takes about 5 seconds.
import express from 'express';
import Redis from 'ioredis';
import { REDIS_URL, log, sleep } from './common.js';
import { watchFaults } from './faults.js';

const PORT = 8090;
const FAIL_RATE = Number(process.env.PAYMENTS_FAIL_RATE || 0.01); // card declined (402)
const UNAVAILABLE_RATE = Number(process.env.PAYMENTS_UNAVAILABLE_RATE || 0.003); // provider hiccup (503)
const faults = watchFaults(new Redis(REDIS_URL));

// Box-Muller: normal(0,1).
function gauss() {
  let u = 0;
  while (u === 0) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

function latencyMs() {
  if (faults.isActive('payments-slow')) return 4500 + Math.random() * 1500;
  // Log-normal around 140 ms with a long-ish tail, like a real provider.
  return Math.min(2500, 140 * Math.exp(0.4 * gauss()));
}

const app = express();
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.post('/charge', express.json(), async (req, res) => {
  const ms = latencyMs();
  await sleep(ms);
  const orderId = req.body?.order_id || 'unknown';
  const roll = Math.random();
  if (roll < FAIL_RATE) {
    res.status(402).json({ error: 'issuer declined' });
    log(`POST /charge 402 ${Math.round(ms)}ms issuer declined order=${orderId}`);
    return;
  }
  if (roll < FAIL_RATE + UNAVAILABLE_RATE) {
    res.status(503).json({ error: 'provider temporarily unavailable' });
    log(`POST /charge 503 ${Math.round(ms)}ms provider temporarily unavailable order=${orderId}`);
    return;
  }
  res.json({ ok: true, charge_id: `ch_${Math.random().toString(36).slice(2, 10)}` });
  log(`POST /charge 200 ${Math.round(ms)}ms order=${orderId}`);
});

app.listen(PORT, '0.0.0.0', () => log(`payments-gateway (simulated) listening on :${PORT}`));
