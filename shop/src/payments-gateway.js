// payments-gateway: TinkerCart's integration with the payment provider.
//
// Workers call POST /charge. The gateway forwards it to the provider with a 30 s timeout
// (release v6) and passes the provider's answer back unchanged, including Retry-After on a 503.
import express from 'express';
import { createLogger } from './common.js';

const PORT = 8090;
const PROVIDER_URL = process.env.PAYMENT_PROVIDER_URL || 'http://payment-provider:8095';
const TIMEOUT_MS = 30000;
const log = createLogger('payments-gateway');

const app = express();
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.post('/charge', express.json(), async (req, res) => {
  const started = Date.now();
  const orderId = req.body?.order_id || 'unknown';
  try {
    const up = await fetch(`${PROVIDER_URL}/v1/charges`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': orderId },
      body: JSON.stringify({ reference: orderId, amount: req.body?.amount_paise, currency: 'INR' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await up.json().catch(() => ({}));
    const ms = Date.now() - started;
    const retryAfter = up.headers.get('retry-after');
    if (retryAfter) res.set('Retry-After', retryAfter);
    if (up.ok) {
      res.json({ ok: true, charge_id: body.id });
      log.info(`POST /charge 200 ${ms}ms`, { order: orderId, provider_ms: ms });
    } else {
      const error = body.error?.message || body.error || `provider ${up.status}`;
      res.status(up.status).json({ error });
      const fields = { order: orderId, provider_status: up.status, retry_after: retryAfter, error };
      if (up.status === 402) log.info(`POST /charge 402 ${ms}ms`, fields);
      else log.warn(`POST /charge ${up.status} ${ms}ms`, fields);
    }
  } catch (e) {
    const ms = Date.now() - started;
    const timeout = e.name === 'TimeoutError';
    res.status(timeout ? 504 : 502).json({ error: timeout ? 'provider timeout' : 'provider unreachable' });
    log.error(`POST /charge ${timeout ? 504 : 502} ${ms}ms`, { order: orderId }, e);
  }
});

app.listen(PORT, '0.0.0.0', () => log.info(`listening on :${PORT}`, { provider: PROVIDER_URL, timeout_ms: TIMEOUT_MS }));
