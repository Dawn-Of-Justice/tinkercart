// Build the corpus, copy it to Cloud Storage and import it into the data store with
// reconciliationMode FULL (contract section 3: the store always equals the last build).
//
//   npm run upload
// Then tell B: indexing takes minutes, sometimes longer.
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { settings, gcloud, api, waitForOperation } from './gcp.mjs';

const s = settings();
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// 1. Build with the real bucket name in the uris.
const build = spawnSync(process.execPath, [join(ROOT, 'tools', 'build.mjs')], {
  stdio: 'inherit', env: { ...process.env, CORPUS_BUCKET: s.bucket },
});
if (build.status !== 0) process.exit(1);

// 2. Mirror build/ to gs://<bucket>/corpus/ (removes documents deleted from the source).
console.log(`upload: syncing build/ to gs://${s.bucket}/corpus/`);
gcloud(['storage', 'rsync', `"${join(ROOT, 'build')}"`, `gs://${s.bucket}/corpus`, '--recursive', '--delete-unmatched-destination-objects', '--quiet']);

// 3. Import.
console.log(`upload: importing into data store ${s.dataStore} (FULL)`);
const started = Date.now();
const res = await api(s, 'POST', `/dataStores/${s.dataStore}/branches/0/documents:import`, {
  gcsSource: { inputUris: [`gs://${s.bucket}/corpus/metadata.jsonl`], dataSchema: 'document' },
  reconciliationMode: 'FULL',
});
if (res.status >= 300) {
  console.error(`import failed to start (${res.status}): ${JSON.stringify(res.json)}`);
  process.exit(1);
}
const op = await waitForOperation(s, res.json.name, 'import');
const meta = op.metadata || {};
const errors = [op.error, ...(op.response?.errorSamples || [])].filter(Boolean);
console.log(`upload: import finished in ${Math.round((Date.now() - started) / 1000)}s; ` +
  `success ${meta.successCount ?? '?'}, failed ${meta.failureCount ?? 0}`);
for (const e of errors.slice(0, 5)) console.log(`  error: ${e.message || JSON.stringify(e)}`);
if (errors.length || Number(meta.failureCount || 0) > 0) process.exit(1);
console.log('upload: done. Tell B the corpus was reloaded; search may take a few minutes to catch up.');
