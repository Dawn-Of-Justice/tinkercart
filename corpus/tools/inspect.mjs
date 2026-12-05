// Read-only look at the Gemini Enterprise side: apps (engines) and their data stores, the
// corpus data store's schema, and a sample document count.
//
//   npm run inspect
import { settings, api } from './gcp.mjs';

const s = settings();
const engines = await api(s, 'GET', '/engines');
console.log('apps (engines):');
for (const e of engines.json.engines || []) {
  console.log(`  ${e.name.split('/').pop()}  "${e.displayName}"  data stores: ${JSON.stringify(e.dataStoreIds || [])}  type: ${e.appType || e.solutionType}`);
}
if (!(engines.json.engines || []).length) console.log(`  none (${engines.status}) ${JSON.stringify(engines.json).slice(0, 200)}`);

const schema = await api(s, 'GET', `/dataStores/${s.dataStore}/schemas/default_schema`);
const props = schema.json.structSchema?.properties || JSON.parse(schema.json.jsonSchema || '{}').properties || {};
console.log(`schema of ${s.dataStore}:`);
for (const [k, v] of Object.entries(props)) {
  const flags = ['indexable', 'searchable', 'retrievable', 'dynamicFacetable'].filter((f) => v[f]).join(',');
  console.log(`  ${k}: ${v.type}${v.items ? `<${v.items.type}>` : ''} ${flags}`);
}

const docs = await api(s, 'GET', `/dataStores/${s.dataStore}/branches/0/documents?pageSize=50`);
console.log(`documents in store: ${(docs.json.documents || []).map((d) => d.id).join(', ')}`);
