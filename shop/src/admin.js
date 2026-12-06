// World admin API (contract section 5), port 8081, header X-World-Token.
//   GET  /faults                  which faults exist and which are on
//   POST /faults/<name>/start     {"duration_s": 600}
//   POST /faults/<name>/stop
//   GET  /owners                  who owns each service
//   GET  /deploys?service=&since=  release history, oldest first; bad-deploy adds to it
//   GET  /panel                   fault control panel (a page; no token to load it, its API calls send one)
//
// A second listener on PUBLIC_PORT (8082) serves the panel and the fault routes WITHOUT a token,
// for the public prototype link, with guardrails: one fault at a time, at most 10 minutes, and a
// cooldown between starts from the same address. It has no /owners.
import { fileURLToPath } from 'node:url';
import express from 'express';
import Redis from 'ioredis';
import { REDIS_URL, log } from './common.js';
import { FAULTS, IMPLEMENTED, faultKey } from './faults.js';
import { allDeploys, recordBadDeploy, recordRollback } from './deploys.js';

const PORT = 8081;
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 8082);
const PUBLIC_MAX_DURATION_S = 600;
const PUBLIC_COOLDOWN_S = 60;
const TOKEN = process.env.WORLD_TOKEN;
const DEFAULT_DURATION_S = 900;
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

routes.get('/faults', async (_req, res) => {
  const ttls = await Promise.all(FAULTS.map((f) => redis.ttl(faultKey(f))));
  res.json(FAULTS.map((name, i) => ({
    name,
    active: ttls[i] > 0,
    implemented: IMPLEMENTED.has(name),
    ends_at: ttls[i] > 0 ? new Date(Date.now() + ttls[i] * 1000).toISOString() : null,
  })));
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
  const pub = req.app.locals.public === true;
  const max = pub ? PUBLIC_MAX_DURATION_S : MAX_DURATION_S;
  const requested = Number(req.body?.duration_s ?? DEFAULT_DURATION_S);
  const duration = Math.max(1, Math.min(max, Number.isFinite(requested) ? Math.round(requested) : DEFAULT_DURATION_S));
  if (pub) {
    const others = (await Promise.all(FAULTS.map(async (f) => (f !== name && (await redis.exists(faultKey(f)))) ? f : null))).filter(Boolean);
    if (others.length) return res.status(409).json({ ok: false, error: `${others[0]} is already running: one fault at a time. Stop it first.` });
    const wait = publicCooldown(req.ip);
    if (wait > 0) return res.status(429).json({ ok: false, error: `Please wait ${wait} s before starting another fault.` });
  }
  const wasActive = (await redis.exists(faultKey(name))) === 1;
  await redis.set(faultKey(name), JSON.stringify({ started_at: new Date().toISOString() }), 'EX', duration);
  log(`fault ${name} started for ${duration}s`);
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
  if (name === 'bad-deploy' && wasActive) {
    const dep = await recordRollback(redis);
    if (dep) log(`deploy ${dep.id} by ${dep.author}: ${dep.summary}`);
  }
  res.json({ ok: true });
});

// Starts from one address are spaced PUBLIC_COOLDOWN_S apart (public port only).
const lastStart = new Map();
function publicCooldown(ip) {
  const now = Date.now();
  const wait = Math.ceil(((lastStart.get(ip) || 0) + PUBLIC_COOLDOWN_S * 1000 - now) / 1000);
  if (wait > 0) return wait;
  lastStart.set(ip, now);
  if (lastStart.size > 5000) lastStart.clear();
  return 0;
}

app.use(routes);
app.listen(PORT, '0.0.0.0', () => log(`world admin API listening on :${PORT}`));

const pub = express();
pub.locals.public = true;
basics(pub);
pub.use(routes);
pub.listen(PUBLIC_PORT, '0.0.0.0', () => log(`public fault panel listening on :${PUBLIC_PORT}`));
