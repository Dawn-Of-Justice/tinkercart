// A stand-in for Earshot's webhook, for testing the world on its own (README rule: "A checks
// the world by pointing its alerts at a request catcher").
//
// Listens on :3001 (Earshot's port) for POST /hooks/grafana, answers 200 at once, saves each
// request with its headers and raw body to CATCH_DIR, and reports which string Grafana
// signed (open question Q5): "<timestamp>:<body>" or the body alone.
//
//   GRAFANA_WEBHOOK_SECRET=... node request-catcher.mjs
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PORT = Number(process.env.CATCHER_PORT || 3001);
const SECRET = process.env.GRAFANA_WEBHOOK_SECRET || '';
const DIR = process.env.CATCH_DIR || './caught';
mkdirSync(DIR, { recursive: true });

const hmac = (s) => createHmac('sha256', SECRET).update(s).digest('hex');
function same(a, b) {
  const x = Buffer.from(a || '');
  const y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
}

let n = 0;
http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    const raw = Buffer.concat(chunks);
    const sig = req.headers['x-grafana-alerting-signature'];
    const ts = req.headers['x-grafana-alerting-timestamp'];
    const signed = !sig ? 'no signature header'
      : ts && same(sig, hmac(`${ts}:${raw}`)) ? 'timestamp + ":" + body'
        : same(sig, hmac(raw)) ? 'body only'
          : 'neither (wrong secret?)';
    let summary = '';
    try {
      const p = JSON.parse(raw);
      summary = `${p.status} ${p.commonLabels?.alertname} severity=${p.commonLabels?.severity} alerts=${p.alerts?.length}`;
    } catch {
      summary = 'body is not JSON';
    }
    const file = join(DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${++n}.json`);
    writeFileSync(file, JSON.stringify({
      received_at: new Date().toISOString(),
      method: req.method,
      url: req.url,
      headers: req.headers,
      signature_matches: signed,
      body_raw: raw.toString('utf8'),
    }, null, 2));
    const age = ts ? `${Math.round(Date.now() / 1000 - Number(ts))}s old` : 'no timestamp header';
    console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${summary}; signed string: ${signed}; timestamp ${age}; saved ${file}`);
  });
}).listen(PORT, '0.0.0.0', () => {
  console.log(`request catcher on :${PORT}, saving to ${DIR}${SECRET ? '' : ' (GRAFANA_WEBHOOK_SECRET not set: cannot check signatures)'}`);
});
