// Deploy history for GET /deploys (contract section 5, brief A4).
//
// SEED is the shop's past releases. The last three are the ones posted in Discord #deploys
// (nova/backend/scripts/seed-discord.ts), so the history and the channel agree; the older ones
// are consistent with the corpus (rb-checkout-timeouts v3 took effect on 20 Oct 2026).
// New records (the bad-deploy fault and its rollback) go in a Redis list, so every process
// sees them and they survive an admin restart.

export const DEPLOYS_KEY = 'deploys:log';

// Each new record is also posted to Discord #deploys, like the release log seeded there
// (DISCORD_DEPLOYS_WEBHOOK_URL, a secret in .env; without it nothing is posted).
const DEPLOYS_WEBHOOK = process.env.DISCORD_DEPLOYS_WEBHOOK_URL || '';
const REPO_URL = 'https://github.com/Dawn-Of-Justice/tinkercart';
function ist(iso) {
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + ' IST';
}
async function postToDiscord(rec) {
  if (!DEPLOYS_WEBHOOK) return;
  const rollback = Boolean(rec.rollback_of);
  const fields = [
    { name: 'When', value: ist(rec.at), inline: true },
    { name: 'By', value: rec.author || 'unknown', inline: true },
  ];
  if (rec.commit) fields.push({ name: 'Commit', value: `[${rec.commit.slice(0, 7)}](${REPO_URL}/commit/${rec.commit})`, inline: true });
  const embed = {
    title: rollback ? `Rolled back · ${rec.service} to ${rec.version}` : `Deployed · ${rec.service} ${rec.version}`,
    description: rec.summary,
    color: rollback ? 0xF59E0B : 0x16A34A,
    fields,
    footer: { text: 'release log' },
  };
  try {
    const r = await fetch(DEPLOYS_WEBHOOK, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) console.log(`#deploys post failed: HTTP ${r.status}`);
  } catch (e) {
    console.log(`#deploys post failed: ${e.message}`);
  }
}
async function save(redis, rec) {
  await redis.rpush(DEPLOYS_KEY, JSON.stringify(rec));
  postToDiscord(rec);
  return rec;
}

// Times are UTC (IST minus 5:30).
export const SEED = [
  { id: 'dep-checkout-api-v38', service: 'checkout-api', version: 'v38', at: '2026-10-29T06:10:00Z', author: 'arjun', summary: 'Address form: PIN code lookup moved to the new geo service' },
  { id: 'dep-order-workers-v16', service: 'order-workers', version: 'v16', at: '2026-11-03T08:45:00Z', author: 'priya', summary: 'Worker logs carry the order id on every line' },
  { id: 'dep-checkout-api-v39', service: 'checkout-api', version: 'v39', at: '2026-11-10T05:30:00Z', author: 'arjun', summary: 'Idempotency key accepted from the order_id field as well as the header' },
  { id: 'dep-order-workers-v17', service: 'order-workers', version: 'v17', at: '2026-11-17T09:20:00Z', author: 'priya', summary: 'Skip abandoned jobs instead of charging them (deadline check)' },
  { id: 'dep-payments-gateway-v6', service: 'payments-gateway', version: 'v6', at: '2026-11-19T11:00:00Z', author: 'rohan', summary: 'Payment client: 30 s request timeout, was 60 s' },
  { id: 'dep-checkout-api-v40', service: 'checkout-api', version: 'v40', at: '2026-11-24T07:15:00Z', author: 'meera', summary: 'Orders table: index on updated_at for the support dashboard' },
  { id: 'dep-order-workers-v18', service: 'order-workers', version: 'v18', at: '2026-11-28T05:50:00Z', author: 'priya', summary: 'Worker concurrency read from config (default 4)' },
  { id: 'dep-payments-gateway-v7', service: 'payments-gateway', version: 'v7', at: '2026-12-02T10:35:00Z', author: 'arjun', summary: 'Payment client v7: retry once on provider 503' },
  { id: 'dep-checkout-api-v41', service: 'checkout-api', version: 'v41', at: '2026-12-04T09:10:00Z', author: 'arjun', summary: 'Checkout copy: clearer "processing payment" screen' },
];

// What the bad-deploy fault ships: a plausible change with a bug that fails some orders.
export const BAD_DEPLOY = {
  service: 'checkout-api',
  author: 'arjun',
  summary: 'Order validation moved to the new pricing rules client',
};

const versionNumber = (v) => Number(String(v).replace(/^v/, '')) || 0;

export async function allDeploys(redis) {
  const extra = (await redis.lrange(DEPLOYS_KEY, 0, -1)).map((s) => JSON.parse(s));
  return [...SEED, ...extra].sort((a, b) => a.at.localeCompare(b.at));
}

// The version a service is running now: the newest record for it.
export async function currentVersion(redis, service) {
  const mine = (await allDeploys(redis)).filter((d) => d.service === service);
  return mine.length ? mine[mine.length - 1].version : 'v1';
}

// A real deploy of new code (tools/vm-autodeploy.py, after a merge to main).
export async function recordDeploy(redis, { service, author, summary, commit }) {
  const all = await allDeploys(redis);
  const top = Math.max(0, ...all.filter((d) => d.service === service).map((d) => versionNumber(d.version)));
  const version = `v${top + 1}`;
  const rec = {
    id: `dep-${service}-${version}`,
    service,
    version,
    at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    author: author || 'unknown',
    summary: summary || 'deploy',
    ...(commit ? { commit } : {}),
  };
  return save(redis, rec);
}

// bad-deploy start: ship the next version of checkout-api.
export async function recordBadDeploy(redis) {
  const all = await allDeploys(redis);
  const top = Math.max(...all.filter((d) => d.service === BAD_DEPLOY.service).map((d) => versionNumber(d.version)));
  const version = `v${top + 1}`;
  const rec = {
    id: `dep-${BAD_DEPLOY.service}-${version}`,
    service: BAD_DEPLOY.service,
    version,
    at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    author: BAD_DEPLOY.author,
    summary: BAD_DEPLOY.summary,
  };
  return save(redis, rec);
}

// bad-deploy stop: roll back to the version before the bad one.
export async function recordRollback(redis) {
  const mine = (await allDeploys(redis)).filter((d) => d.service === BAD_DEPLOY.service);
  const bad = mine[mine.length - 1];
  const good = [...mine].reverse().find((d) => !d.rollback_of && d.summary !== BAD_DEPLOY.summary && d.id !== bad.id);
  if (!bad || !good) return null;
  const rec = {
    id: `${bad.id}-rollback`,
    service: BAD_DEPLOY.service,
    version: good.version,
    at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    author: BAD_DEPLOY.author,
    summary: `Rollback of ${bad.version} to ${good.version}: orders failing after ${bad.version}`,
    rollback_of: bad.id,
  };
  return save(redis, rec);
}
