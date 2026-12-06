// World admin API (contract section 5), port 8081, header X-World-Token.
//   GET  /faults                  which faults exist, which are on, since when
//   POST /faults/<name>/start     runs until stopped; optional {"duration_s": 600} switches it off by itself
//   POST /faults/<name>/stop
//   GET  /owners                  who owns each service
//   GET  /deploys?service=&since=  release history, oldest first; bad-deploy adds to it
//   POST /deploys                 (token only) record a deploy: {service, author, summary, commit}
//                                 (tools/vm-autodeploy.py, after a merge to main)
//   GET  /panel                   fault control panel (a page; no token to load it, its API calls send one)
//
// A second listener on PUBLIC_PORT (8082) serves the panel and the fault routes WITHOUT a token,
// for the public prototype link. One guardrail: one fault at a time. It has no /owners.
import { fileURLToPath } from 'node:url';
import express from 'express';
import Redis from 'ioredis';
import { REDIS_URL, log } from './common.js';
import { FAULTS, IMPLEMENTED, FIXABLE, faultKey, lastKey } from './faults.js';
import { allDeploys, recordBadDeploy, recordDeploy, recordRollback } from './deploys.js';

const PORT = 8081;
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 8082);

const TOKEN = process.env.WORLD_TOKEN;
const MAX_DURATION_S = 3600;
const redis = new Redis(REDIS_URL);

const OWNERS = [
  { service: 'checkout-api', owner: 'arjun', backup: 'meera', discord_id: '' },
  { service: 'order-queue', owner: 'priya', backup: 'arjun', discord_id: '' },
  { service: 'order-workers', owner: 'priya', backup: 'arjun', discord_id: '' },
  { service: 'orders-db', owner: 'meera', backup: 'priya', discord_id: '' },
  { service: 'payments-gateway', owner: 'rohan', backup: 'meera', discord_id: '' },
];

// The page holds no secrets. On the token port it asks for WORLD_TOKEN; on the public port it
// needs none.
const PANEL = fileURLToPath(new URL('./panel/index.html', import.meta.url));
function basics(app) {
  app.use(express.json());
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.get('/', (_req, res) => res.redirect('/panel'));
  app.get('/panel', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(PANEL));
}

const app = express();
basics(app);
app.use((req, res, next) => {
  if (!TOKEN) return res.status(500).json({ ok: false, error: 'WORLD_TOKEN is not set on the server' });
  if (req.get('X-World-Token') !== TOKEN) return res.status(401).json({ ok: false, error: 'missing or wrong X-World-Token' });
  next();
});
app.get('/owners', (_req, res) => res.json(OWNERS));
app.post('/deploys', async (req, res) => {
  const { service, author, summary, commit } = req.body || {};
  if (!OWNERS.some((o) => o.service === service)) return res.status(400).json({ ok: false, error: 'unknown service' });
  const rec = await recordDeploy(redis, { service, author: String(author || '').slice(0, 60), summary: String(summary || '').slice(0, 200), commit: commit ? String(commit).slice(0, 40) : undefined });
  log(`deploy ${rec.id} by ${rec.author}: ${rec.summary}`);
  res.json(rec);
});

const routes = express.Router();

routes.get('/deploys', async (req, res) => {
  const { service, since } = req.query;
  let sinceMs = null;
  if (since !== undefined) {
    sinceMs = Date.parse(String(since));
    if (Number.isNaN(sinceMs)) return res.status(400).json({ ok: false, error: 'since must be an RFC 3339 time, e.g. 2026-12-04T00:00:00Z' });
  }
  const list = (await allDeploys(redis))
    .filter((d) => !service || d.service === service)
    .filter((d) => sinceMs === null || Date.parse(d.at) >= sinceMs);
  res.json(list);
});

// A fault runs until someone stops it, like a real incident. Only a start that asked for
// duration_s has an end time (TTL); ttl -1 means "on, no end".
routes.get('/faults', async (_req, res) => {
  const [values, ttls, lasts] = await Promise.all([
    redis.mget(FAULTS.map(faultKey)),
    Promise.all(FAULTS.map((f) => redis.ttl(faultKey(f)))),
    Promise.all(FAULTS.map((f) => redis.hgetall(lastKey(f)))),
  ]);
  res.json(FAULTS.map((name, i) => {
    let startedAt = null;
    try { startedAt = values[i] ? JSON.parse(values[i]).started_at || null : null; } catch { /* old value */ }
    return {
      name,
      active: values[i] !== null,
      implemented: IMPLEMENTED.has(name),
      fixable: FIXABLE.has(name),
      started_at: startedAt,
      ends_at: ttls[i] > 0 ? new Date(Date.now() + ttls[i] * 1000).toISOString() : null,
      // How the last run ended: {outcome: stopped|resolved, at, commit, subject, restore}
      last: Object.keys(lasts[i]).length ? lasts[i] : null,
    };
  }));
});

function checkName(req, res) {
  const { name } = req.params;
  if (!FAULTS.includes(name)) {
    res.status(404).json({ ok: false, error: `unknown fault; known: ${FAULTS.join(', ')}` });
    return null;
  }
  return name;
}

routes.post('/faults/:name/start', async (req, res) => {
  const name = checkName(req, res);
  if (!name) return;
  if (!IMPLEMENTED.has(name)) return res.status(501).json({ ok: false, error: `${name} is not built yet` });
  const requested = req.body?.duration_s === undefined ? null : Number(req.body.duration_s);
  const duration = Number.isFinite(requested) && requested > 0 ? Math.min(MAX_DURATION_S, Math.round(requested)) : null;
  if (req.app.locals.public === true) {
    const others = (await Promise.all(FAULTS.map(async (f) => (f !== name && (await redis.exists(faultKey(f)))) ? f : null))).filter(Boolean);
    if (others.length) return res.status(409).json({ ok: false, error: `${others[0]} is already running: one fault at a time. Stop it first.` });
  }
  const old = await redis.get(faultKey(name));
  const wasActive = old !== null;
  let startedAt = new Date().toISOString();
  try { if (old) startedAt = JSON.parse(old).started_at || startedAt; } catch { /* old value */ }
  const value = JSON.stringify({ started_at: startedAt });
  if (duration) await redis.set(faultKey(name), value, 'EX', duration);
  else await redis.set(faultKey(name), value);
  if (!wasActive) await redis.del(lastKey(name));
  log(`fault ${name} started${duration ? ` for ${duration}s` : ', runs until stopped'}`);
  if (name === 'bad-deploy' && !wasActive) {
    const dep = await recordBadDeploy(redis);
    log(`deploy ${dep.id} by ${dep.author}: ${dep.summary}`);
  }
  res.json({ ok: true });
});

routes.post('/faults/:name/stop', async (req, res) => {
  const name = checkName(req, res);
  if (!name) return;
  const wasActive = (await redis.del(faultKey(name))) === 1;
  log(`fault ${name} stopped`);
  if (wasActive) await redis.hset(lastKey(name), { outcome: 'stopped', at: new Date().toISOString() });
  if (name === 'bad-deploy' && wasActive) {
    const dep = await recordRollback(redis);
    if (dep) log(`deploy ${dep.id} by ${dep.author}: ${dep.summary}`);
  }
  res.json({ ok: true });
});

app.use(routes);
app.listen(PORT, '0.0.0.0', () => log(`world admin API listening on :${PORT}`));

const pub = express();
pub.locals.public = true;
basics(pub);
pub.use(routes);
pub.listen(PUBLIC_PORT, '0.0.0.0', () => log(`public fault panel listening on :${PUBLIC_PORT}`));
