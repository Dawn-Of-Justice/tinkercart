// One-time setup, safe to run again: the corpus bucket and the Gemini Enterprise data store
// (contract section 0: A creates both). Connecting the store to the app is done with B.
//
//   npm run setup
import { settings, gcloud, api, waitForOperation } from './gcp.mjs';

const s = settings();

// 1. Bucket
const bucketUrl = `gs://${s.bucket}`;
if (gcloud(['storage', 'buckets', 'describe', bucketUrl, '--format=value(name)'], { allowFail: true }).ok) {
  console.log(`bucket ${bucketUrl}: exists`);
} else {
  gcloud(['storage', 'buckets', 'create', bucketUrl, `--project=${s.project}`, `--location=${s.bucketLocation}`,
    '--uniform-bucket-level-access', '--public-access-prevention']);
  console.log(`bucket ${bucketUrl}: created in ${s.bucketLocation}`);
}

// 2. Data store (unstructured documents with metadata)
const got = await api(s, 'GET', `/dataStores/${s.dataStore}`);
if (got.status === 200) {
  console.log(`data store ${s.dataStore}: exists`);
} else if (got.status === 404) {
  const made = await api(s, 'POST', `/dataStores?dataStoreId=${s.dataStore}`, {
    displayName: 'TinkerCart incidents and runbooks',
    industryVertical: 'GENERIC',
    solutionTypes: ['SOLUTION_TYPE_SEARCH'],
    contentConfig: 'CONTENT_REQUIRED',
  });
  if (made.status >= 300) {
    console.error(`creating data store failed (${made.status}): ${JSON.stringify(made.json)}`);
    process.exit(1);
  }
  if (made.json.name && !made.json.done) await waitForOperation(s, made.json.name, 'create data store');
  console.log(`data store ${s.dataStore}: created`);
} else {
  console.error(`checking data store failed (${got.status}): ${JSON.stringify(got.json)}`);
  process.exit(1);
}
console.log('next: npm run upload, then connect the data store to the Gemini Enterprise app (with B)');
