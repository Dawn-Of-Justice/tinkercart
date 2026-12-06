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
// No ports: it needs the Docker socket, so nothing can reach it from outside.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import Redis from 'ioredis';
import pg from 'pg';
import { REDIS_URL, DATABASE_URL, log, sleep } from './common.js';
import { FAULTS, faultKey } from './faults.js';
import { currentVersion } from './deploys.js';

const CHECKOUT_URL = process.env.CHECKOUT_URL || 'http://checkout-api:8080';
const WORKERS_CONTAINER = process.env.WORKERS_CONTAINER || 'world-order-workers-1';
const CHECKOUT_CONTAINER = process.env.CHECKOUT_CONTAINER || 'world-checkout-api-1';
const DOCKER_SOCKET = '/var/run/docker.sock';
const DISK_DIR = process.env.DISK_FILL_DIR || '/pgvol';
const DISK_FILL_MAX_BYTES = Number(process.env.DISK_FILL_MAX_BYTES || 8 * 1024 ** 3);
const BACKUP_FILE = path.join(DISK_DIR, 'backups', 'orders-full.dump');
const EXPORT_TAG = 'support export: orders_by_region';

const redis = new Redis(REDIS_URL);

// ---- bad-deploy: release settings for checkout-api ----
async function syncRelease(badDeployOn) {
  const version = await currentVersion(redis, 'checkout-api');
  const pricing = badDeployOn ? 'v2' : 'v1';
  const now = await redis.hgetall('config:checkout-api');
  if (now.release !== version || now.pricing_rules_client !== pricing) {
    await redis.hset('config:checkout-api', { release: version, pricing_rules_client: pricing });
    log(`config:checkout-api release=${version} pricing_rules_client=${pricing}`);
    restartContainer(CHECKOUT_CONTAINER); // a deploy (or rollback) recreates checkout-api
  }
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

    if (stopped('workers-stall')) restartContainer(WORKERS_CONTAINER);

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
