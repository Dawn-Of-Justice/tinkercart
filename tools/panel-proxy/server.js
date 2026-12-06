// Public front door for the fault control panel: a Cloud Run service with a readable HTTPS
// address that forwards to the panel's listener on the world VM over the VPC. It passes only
// the panel's own paths; everything else is 404.
import http from 'node:http';

const TARGET = new URL(process.env.TARGET || 'http://10.160.0.2:80');
const PORT = Number(process.env.PORT || 8080);
const ALLOWED = [/^\/$/, /^\/panel$/, /^\/healthz$/, /^\/faults$/, /^\/faults\/[a-z-]+\/(start|stop)$/, /^\/deploys$/];
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host']);

http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (!ALLOWED.some((re) => re.test(path)) || !['GET', 'POST'].includes(req.method)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end('{"ok":false,"error":"not found"}');
  }
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
  const up = http.request({ host: TARGET.hostname, port: TARGET.port || 80, method: req.method, path: req.url, headers, timeout: 15000 }, (r) => {
    const out = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.has(k)));
    if (r.statusCode >= 300 && r.statusCode < 400 && out.location) out.location = out.location.replace(/^https?:\/\/[^/]+/, '');
    res.writeHead(r.statusCode, out);
    r.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end('{"ok":false,"error":"the shop\'s admin service is not reachable right now"}');
  });
  req.pipe(up);
}).listen(PORT, () => console.log(`panel proxy on :${PORT} -> ${TARGET.href}`));
