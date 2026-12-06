// fault-agent: makes each fault's cause happen in the shop, and undoes it on stop.
//
// The admin API (panel) only flips `fault:<name>` keys in Redis. This process watches them and
// acts like the outside world would; nothing in shop/ knows about faults:
//   bad-deploy         release v42 switches checkout-api to the v2 pricing rules client
//                      (config:checkout-api) and restarts it, as a deploy does; stop rolls
//                      back to the previous release the same way
//   db-pool-exhausted  the support dashboard asks checkout-api for the orders_by_region export
//                      every 30 s; stop stops asking and cancels the running export queries
//   workers-stall      (the provider goes into maintenance: provider.js); stop restarts
//                      order-workers, as on-call would, through the Docker socket
//   payments-slow      (provider.js only)
//   novel-disk-full    a backup file grows on orders-db's volume until the disk is full;
//                      stop deletes it. Only on a small volume (DISK_FILL_MAX_BYTES).
//
// Fix-aware: the first three are bugs in shop/. If new code is deployed while one runs (a merge
// to main, tools/vm-autodeploy.py) and the shop then stays healthy for HEALTHY_FOR_S, the fix
// worked: the fault ends as "resolved" (fault:last:<name>). The fix stays on main; the next Start
// of that fault puts the bug back first (admin.js, tools/vm-autodeploy.py).
// No ports: it needs the Docker socket, so nothing can reach it from outside.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import Redis from 'ioredis';
import pg from 'pg';
import { REDIS_URL, DATABASE_URL, log, sleep } from './common.js';
import { FAULTS, FIXABLE, faultKey, lastKey, runKey, confirmingKey, DEPLOY_COMMIT, DEPLOY_SUBJECT, DEPLOY_SHOP_COMMIT } from './faults.js';

// Only a deploy that changed the shop's code can be a fix.
const shopCommit = async () => (await redis.get(DEPLOY_SHOP_COMMIT)) || (await redis.get(DEPLOY_COMMIT)) || '';
import { currentVersion } from './deploys.js';

const CHECKOUT_URL = process.env.CHECKOUT_URL || 'http://checkout-api:8080';
const WORKERS_CONTAINER = process.env.WORKERS_CONTAINER || 'world-order-workers-1';
const CHECKOUT_CONTAINER = process.env.CHECKOUT_CONTAINER || 'world-checkout-api-1';
const DOCKER_SOCKET = '/var/run/docker.sock';
const DISK_DIR = process.env.DISK_FILL_DIR || '/pgvol';
const DISK_FILL_MAX_BYTES = Number(process.env.DISK_FILL_MAX_BYTES || 8 * 1024 ** 3);
const BACKUP_FILE = path.join(DISK_DIR, 'backups', 'orders-full.dump');
const EXPORT_TAG = 'support export: orders_by_region';
const PROMETHEUS_URL = process.env.PROMETHEUS_URL || 'http://prometheus:9090';
const HEALTHY_FOR_S = Number(process.env.HEALTHY_FOR_S || 60);

const redis = new Redis(REDIS_URL);

// ---- bad-deploy: release settings for checkout-api ----
async function syncRelease(badDeployOn) {
  const version = await currentVersion(redis, 'checkout-api');
  const pricing = badDeployOn ? 'v2' : 'v1';
  const now = await redis.hgetall('config:checkout-api');
  if (now.release !== version || now.pricing_rules_client !== pricing) {
    await redis.hset('config:checkout-api', { release: version, pricing_rules_client: pricing });
    log(`config:checkout-api release=${version} pricing_rules_client=${pricing}`);
    // Switching the pricing client is a release of checkout-api: it is recreated. A new version
    // label alone (a code deploy already restarted it) needs no restart.
    if (now.pricing_rules_client !== pricing) restartContainer(CHECKOUT_CONTAINER);
  }
}

// ---- fix-aware: is the shop healthy again after a deploy? ----
async function promValue(query) {
  try {
    const r = await fetch(`${PROMETHEUS_URL}/api/v1/query?query=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(4000) });
    const v = (await r.json()).data?.result?.[0]?.value?.[1];
    return v === undefined || v === 'NaN' ? null : Number(v);
  } catch { return null; }
}
// "Fixed" means what customers see is fine, as an on-call engineer would judge it: checkout fast
// (p95 under 2 s) and under 2% of orders failing, timeouts included. db-pool also needs its pool
// below 90% on average over a minute (brief spikes are fine, a pool that stays full is not);
// workers-stall needs jobs moving and a short queue.
const ORDERS = 'service="checkout-api",route="/orders"';
async function healthy(fault) {
  const [rps, errors, p95] = await Promise.all([
    promValue(`sum(rate(http_requests_total{${ORDERS}}[30s]))`),
    promValue(`(sum(rate(http_requests_total{${ORDERS},status=~"5.."}[30s])) or vector(0)) / sum(rate(http_requests_total{${ORDERS}}[30s]))`),
    promValue(`histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{${ORDERS}}[30s])))`),
  ]);
  if (!(rps > 0.5) || errors === null || errors > 0.02 || p95 === null || p95 > 2) return false;
  if (fault === 'db-pool-exhausted') {
    const pool = await promValue('max(avg_over_time((db_pool_in_use{service="orders-db"} / db_pool_size{service="orders-db"})[1m:5s]))');
    return pool !== null && pool < 0.9;
  }
  if (fault === 'workers-stall') {
    const [jobs, queue] = await Promise.all([
      promValue('sum(rate(worker_jobs_processed_total{service="order-workers"}[30s]))'),
      promValue('sum(queue_depth{service="order-queue"})'),
    ]);
    return jobs > 0.5 && queue !== null && queue < 50;
  }
  return true;
}

const healthySince = {};   // fault -> ms when it became healthy after a deploy
const resolved = new Set(); // ended by a fix, not by Stop
async function checkFixed(fault) {
  const [deployed, run] = await Promise.all([shopCommit(), redis.hgetall(runKey(fault))]);
  const notYet = async () => { delete healthySince[fault]; await redis.del(confirmingKey(fault)); };
  if (!deployed || !run.commit || deployed === run.commit) return notYet();
  if (!(await healthy(fault))) {
    // A fix is deployed but the shop is not healthy (yet): the panel says it is waiting.
    await redis.hset(confirmingKey(fault), { commit: deployed, healthy_s: 0, need_s: HEALTHY_FOR_S });
    delete healthySince[fault];
    return;
  }
  healthySince[fault] ??= Date.now();
  const healthyFor = Math.round((Date.now() - healthySince[fault]) / 1000);
  await redis.hset(confirmingKey(fault), { commit: deployed, healthy_s: healthyFor, need_s: HEALTHY_FOR_S });
  if (healthyFor < HEALTHY_FOR_S) return;
  delete healthySince[fault];
  await redis.del(confirmingKey(fault));
  const subject = (await redis.get(DEPLOY_SUBJECT)) || '';
  resolved.add(fault);
  await redis.hset(lastKey(fault), { outcome: 'resolved', at: new Date().toISOString(), commit: deployed, subject });
  await redis.del(faultKey(fault));
  log(`${fault}: resolved by deploy ${deployed.slice(0, 7)} "${subject}" (healthy for ${HEALTHY_FOR_S}s)`);
}

// ---- db-pool-exhausted: the support dashboard's export ----
let exportTimer = null;
function requestExport() {
  fetch(`${CHECKOUT_URL}/internal/exports/orders-by-region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-By': 'support-dashboard' },
    body: JSON.stringify({ days: 30 }),
    signal: AbortSignal.timeout(15 * 60 * 1000),
  }).then((r) => r.body?.cancel()).catch(() => {});
}
async function cancelExport() {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  try {
    await c.connect();
    const { rowCount } = await c.query(
      `SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE query LIKE '%' || $1 || '%' AND pid <> pg_backend_pid()`,
      [EXPORT_TAG],
    );
    log(`cancelled ${rowCount} export queries`);
  } catch (e) {
    log(`could not cancel the export: ${e.message}`);
  } finally {
    await c.end().catch(() => {});
  }
}

// ---- restart a shop container through the Docker API ----
function restartContainer(name) {
  if (!fs.existsSync(DOCKER_SOCKET)) return log(`no Docker socket: restart ${name} by hand`);
  const req = http.request({ socketPath: DOCKER_SOCKET, method: 'POST', path: `/containers/${name}/restart?t=5` }, (res) => {
    res.resume();
    log(`restart ${name}: HTTP ${res.statusCode}`);
  });
  req.on('error', (e) => log(`restart ${name} failed: ${e.message}`));
  req.end();
}

// ---- novel-disk-full: a backup that fills orders-db's volume ----
let filling = false;
async function fillDisk() {
  let st;
  try { st = await fs.promises.statfs(DISK_DIR); } catch (e) { return log(`disk fill: ${DISK_DIR} not available (${e.message})`); }
  const size = st.blocks * st.bsize;
  if (size > DISK_FILL_MAX_BYTES) return log(`disk fill refused: ${DISK_DIR} is ${(size / 1024 ** 3).toFixed(1)} GiB, more than DISK_FILL_MAX_BYTES`);
  await fs.promises.mkdir(path.dirname(BACKUP_FILE), { recursive: true });
  const fh = await fs.promises.open(BACKUP_FILE, 'a');
  filling = true;
  const startFree = st.bavail * st.bsize;
  const chunk = Buffer.alloc(Math.max(1024 * 1024, Math.floor(startFree / 80)), 7); // ~20 s at 4 writes/s
  log(`disk fill: ${(startFree / 1024 ** 2).toFixed(0)} MiB free, writing ${BACKUP_FILE}`);
  try {
    while (filling) {
      const now = await fs.promises.statfs(DISK_DIR);
      const free = now.bavail * now.bsize;
      // Take every free byte: orders-db fails at its next page or WAL write, as on a real full disk.
      if (free > 0) {
        try { await fh.write(chunk.subarray(0, Math.min(chunk.length, free))); } catch { /* full */ }
      }
      await sleep(250);
    }
  } finally {
    await fh.close().catch(() => {});
  }
}
async function freeDisk() {
  filling = false;
  await sleep(300);
  try { await fs.promises.rm(BACKUP_FILE, { force: true }); log('disk fill: backup file removed'); } catch (e) { log(`disk fill: remove failed: ${e.message}`); }
}

// ---- main loop: act on changes ----
let before = Object.fromEntries(FAULTS.map((f) => [f, false]));
let firstRound = true;
let tick = 0;
for (;;) {
  try {
    const values = await redis.mget(FAULTS.map(faultKey));
    const on = Object.fromEntries(FAULTS.map((f, i) => [f, values[i] !== null]));
    const started = (f) => on[f] && (!before[f] || firstRound);
    const stopped = (f) => !on[f] && before[f];

    for (const f of FIXABLE) {
      // After an agent restart (a deploy of control/), keep the commit the run started on.
      if (started(f) && !(firstRound && (await redis.hexists(runKey(f), 'commit')))) {
        await redis.hset(runKey(f), { commit: await shopCommit() });
        resolved.delete(f);
      }
      if (stopped(f)) await redis.del(runKey(f), confirmingKey(f));
      if (on[f] && tick % 5 === 0) await checkFixed(f);
    }

    if (started('bad-deploy') || stopped('bad-deploy') || tick % 5 === 0) await syncRelease(on['bad-deploy']);

    if (started('db-pool-exhausted')) {
      log('db-pool-exhausted: support dashboard starts requesting the export');
      requestExport();
      exportTimer = setInterval(requestExport, 30000);
    }
    if (stopped('db-pool-exhausted') || (firstRound && !on['db-pool-exhausted'])) {
      if (exportTimer) clearInterval(exportTimer);
      exportTimer = null;
      if (!firstRound) log('db-pool-exhausted: export requests stopped');
      await cancelExport();
    }

    // Stop means on-call restarted the workers; after a fix the deploy already recreated them.
    if (stopped('workers-stall') && !resolved.has('workers-stall')) restartContainer(WORKERS_CONTAINER);

    if (started('novel-disk-full')) fillDisk().catch((e) => log(`disk fill failed: ${e.message}`));
    if (stopped('novel-disk-full') || (firstRound && !on['novel-disk-full'])) await freeDisk();

    before = on;
    firstRound = false;
  } catch (e) {
    log(`agent: ${e.message}`);
  }
  tick++;
  await sleep(1000);
}
