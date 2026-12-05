// Small helpers shared by setup.mjs and upload.mjs: settings, gcloud, and REST calls to the
// Discovery Engine API (Gemini Enterprise's API) with the caller's gcloud credentials.
import { spawnSync } from 'node:child_process';

export function settings() {
  const s = {
    project: process.env.GCP_PROJECT_ID,
    bucket: process.env.CORPUS_BUCKET,
    dataStore: process.env.GE_DATA_STORE_ID,
    location: process.env.GE_LOCATION || 'global',
    bucketLocation: process.env.CORPUS_BUCKET_LOCATION || 'asia-south1',
  };
  const missing = [['GCP_PROJECT_ID', s.project], ['CORPUS_BUCKET', s.bucket], ['GE_DATA_STORE_ID', s.dataStore]]
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`set ${missing.join(', ')} (in world/corpus/.env or the environment); see .env.example`);
    process.exit(1);
  }
  s.base = `https://discoveryengine.googleapis.com/v1/projects/${s.project}/locations/${s.location}/collections/default_collection`;
  return s;
}

// Run gcloud (gcloud.cmd on Windows, hence the shell). Arguments are fixed strings from this
// code and the settings above, never user input from elsewhere.
export function gcloud(args, { allowFail = false } = {}) {
  const r = spawnSync('gcloud', args, { shell: true, encoding: 'utf8' });
  if (r.status !== 0 && !allowFail) {
    console.error(`gcloud ${args.join(' ')} failed:\n${r.stderr || r.stdout}`);
    process.exit(1);
  }
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

let token;
export async function api(s, method, url, body) {
  token ??= gcloud(['auth', 'print-access-token']).out;
  const res = await fetch(url.startsWith('http') ? url : `${s.base}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Goog-User-Project': s.project,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

export async function waitForOperation(s, name, label) {
  for (let i = 0; i < 120; i++) {
    const { json } = await api(s, 'GET', `https://discoveryengine.googleapis.com/v1/${name}`);
    if (json.done) return json;
    if (i % 4 === 0) console.log(`  ${label}: still running...`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.error(`${label}: gave up waiting after 10 minutes; operation ${name}`);
  process.exit(1);
}
