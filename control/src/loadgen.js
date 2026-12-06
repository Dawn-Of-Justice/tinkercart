// loadgen: pretend customers (control side, not TinkerCart's code).
// - Arrivals are random (Poisson) around LOADGEN_RPS orders a second.
// - Traffic has a daily shape in India time (quiet before dawn, busiest in the evening)
//   and a slow random drift, so the graphs look lived-in.
// - A customer who gets a 504 waits a moment and taps Pay once more with the same order id.
import { randomUUID } from 'node:crypto';
import { log, sleep } from './common.js';

const CHECKOUT_URL = process.env.CHECKOUT_URL || 'http://checkout-api:8080';
const BASE_RPS = Number(process.env.LOADGEN_RPS || 5);
const DAILY_SHAPE = process.env.LOADGEN_DAILY_SHAPE !== 'false';
const RETRY_DELAY_MS = 1500;

// Where orders are delivered, by share of orders.
const REGIONS = [['north', 0.22], ['south', 0.26], ['west', 0.22], ['east', 0.14], ['north-east', 0.08], ['central', 0.08]];
function pickRegion() {
  let r = Math.random();
  for (const [name, share] of REGIONS) { if ((r -= share) < 0) return name; }
  return 'south';
}

// Relative traffic for each hour of the day, IST. Kept between 0.6 and 1.4 so that even a
// 3 a.m. demo has enough orders for the faults to show.
const HOURLY = [0.7, 0.65, 0.6, 0.6, 0.6, 0.65, 0.75, 0.85, 0.95, 1.0, 1.05, 1.1,
  1.15, 1.1, 1.0, 1.0, 1.05, 1.15, 1.25, 1.35, 1.4, 1.3, 1.05, 0.85];

function dailyFactor(now = new Date()) {
  if (!DAILY_SHAPE) return 1;
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const h = ist.getUTCHours() + ist.getUTCMinutes() / 60;
  const a = HOURLY[Math.floor(h) % 24];
  const b = HOURLY[(Math.floor(h) + 1) % 24];
  return a + (b - a) * (h - Math.floor(h));
}

// Slow random walk between 0.85 and 1.15.
let drift = 1;
setInterval(() => {
  drift = Math.min(1.15, Math.max(0.85, drift + (Math.random() - 0.5) * 0.04));
}, 5000).unref();

const stats = { orders: 0, paid: 0, timeouts: 0, failed: 0, retries: 0, retryPaid: 0 };

async function post(orderId, amount, region, attempt) {
  try {
    const res = await fetch(`${CHECKOUT_URL}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': orderId,
        'X-Retry-Attempt': String(attempt),
      },
      body: JSON.stringify({ order_id: orderId, amount_paise: amount, delivery: { region } }),
      signal: AbortSignal.timeout(20000),
    });
    return res.status;
  } catch {
    return 0; // connection refused or our own timeout
  }
}

async function customer() {
  const orderId = `ord_${randomUUID().slice(0, 8)}`;
  const amount = 9900 + Math.floor(Math.random() * 240000); // ₹99 to ₹2,499
  const region = pickRegion();
  stats.orders++;
  let status = await post(orderId, amount, region, 0);
  if (status === 504 || status === 0) {
    stats.retries++;
    await sleep(RETRY_DELAY_MS);
    status = await post(orderId, amount, region, 1);
    if (status === 200) stats.retryPaid++;
  }
  if (status === 200) stats.paid++;
  else if (status === 504 || status === 0) stats.timeouts++;
  else stats.failed++;
}

setInterval(() => {
  log(`loadgen: last 30s ${stats.orders} orders, ${stats.paid} paid, ${stats.timeouts} gave up after timeout, ` +
    `${stats.failed} failed, ${stats.retries} retried (${stats.retryPaid} paid on retry); rate now ${currentRate().toFixed(1)}/s`);
  Object.keys(stats).forEach((k) => { stats[k] = 0; });
}, 30000).unref();

const currentRate = () => BASE_RPS * dailyFactor() * drift;

log(`loadgen: base ${BASE_RPS} orders/s against ${CHECKOUT_URL}, daily shape ${DAILY_SHAPE ? 'on' : 'off'}`);
for (;;) {
  const rate = Math.max(0.1, currentRate());
  await sleep(-Math.log(1 - Math.random()) / rate * 1000); // exponential gap
  customer(); // do not wait: customers overlap
}
