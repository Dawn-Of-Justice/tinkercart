// Build the corpus: Markdown with front matter -> HTML + metadata.jsonl (contract section 3).
//
//   CORPUS_BUCKET=my-bucket node tools/build.mjs
//
// Front matter is the one source of truth for each document's metadata. The build checks it
// against the contract and stops on the first problem, so a bad document never reaches the
// data store. Output goes to build/ (git-ignored).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { marked } from 'marked';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const OUT = join(ROOT, 'build');
const BUCKET = process.env.CORPUS_BUCKET || 'BUCKET';

// Contract section 1 and 3.
const SERVICES = ['checkout-api', 'order-queue', 'order-workers', 'orders-db', 'payments-gateway'];
const DOC_TYPES = { incident: 'incidents', runbook: 'runbooks', ownership: 'other', deploy: 'other' };
const ID_RE = /^[a-z][a-z0-9-]{0,62}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// structData fields, in the order they are written. Anything else in front matter is for
// the build only (for example `team` on the ownership list) and is not exported.
const EXPORTED = ['doc_type', 'runbook_id', 'service', 'title', 'date', 'version', 'severity', 'status', 'symptoms', 'owner', 'url'];

function fail(file, msg) {
  console.error(`corpus build: ${file}: ${msg}`);
  process.exit(1);
}

function readDoc(file) {
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) fail(file, 'missing front matter (--- ... ---) at the top');
  const meta = parseYaml(m[1]);
  // YAML reads 2026-08-14 as a Date; keep dates as the plain string the contract wants.
  for (const [k, v] of Object.entries(meta)) if (v instanceof Date) meta[k] = v.toISOString().slice(0, 10);
  return { file, meta, body: m[2] };
}

function listMarkdown(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? listMarkdown(p) : e.name.endsWith('.md') ? [p] : [];
  });
}

function validate(doc, team) {
  const { file, meta } = doc;
  const need = (k) => { if (meta[k] === undefined || meta[k] === '') fail(file, `missing "${k}"`); };
  ['id', 'doc_type', 'service', 'title', 'date', 'url', 'owner'].forEach(need);
  if (!ID_RE.test(meta.id)) fail(file, `id "${meta.id}" must be lowercase letters, digits and hyphens, 1-63 chars, starting with a letter`);
  if (basename(file, '.md') !== meta.id) fail(file, `file name must be ${meta.id}.md`);
  if (!(meta.doc_type in DOC_TYPES)) fail(file, `doc_type must be one of ${Object.keys(DOC_TYPES).join(', ')}`);
  const services = meta.doc_type === 'ownership' ? ['all'] : SERVICES;
  if (!services.includes(meta.service)) fail(file, `service must be one of ${services.join(', ')}`);
  if (!DATE_RE.test(meta.date)) fail(file, 'date must be YYYY-MM-DD');
  if (!/^https:\/\/wiki\.tinkercart\.example\//.test(meta.url)) fail(file, 'url must be on https://wiki.tinkercart.example/');
  if (!team.has(meta.owner)) fail(file, `owner "${meta.owner}" is not in the ownership list team (${[...team].join(', ')})`);

  if (meta.doc_type === 'runbook') {
    ['version', 'status', 'runbook_id'].forEach(need);
    if (!Number.isInteger(meta.version) || meta.version < 1) fail(file, 'version must be a whole number');
    if (!['current', 'superseded'].includes(meta.status)) fail(file, 'runbook status must be current or superseded');
    if (meta.id !== `${meta.runbook_id}-v${meta.version}`) fail(file, `id must be ${meta.runbook_id}-v${meta.version}`);
    if (!meta.runbook_id.startsWith('rb-')) fail(file, 'runbook_id must start with rb-');
  }
  if (meta.doc_type === 'incident') {
    ['status', 'severity', 'symptoms'].forEach(need);
    if (meta.status !== 'resolved') fail(file, 'incident status must be resolved');
    if (!['page', 'ticket'].includes(meta.severity)) fail(file, 'severity must be page or ticket');
    if (!Array.isArray(meta.symptoms) || meta.symptoms.length === 0 || meta.symptoms.some((s) => typeof s !== 'string')) {
      fail(file, 'symptoms must be a list of short phrases');
    }
    if (!/^inc-\d{4}-\d{3}$/.test(meta.id)) fail(file, 'incident id must look like inc-2026-014');
  }
}

const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The first lines repeat the metadata in plain text, so the model can read it even if the
// metadata is not surfaced (contract section 3).
function header(meta) {
  const rows = [['Document id', meta.id], ['Title', meta.title], ['Service', meta.service], ['Date', meta.date]];
  if (meta.doc_type === 'runbook') rows.push(['Runbook', meta.runbook_id], ['Version', meta.version], ['Status', meta.status]);
  if (meta.doc_type === 'incident') rows.push(['Severity', meta.severity], ['Status', meta.status], ['Symptoms', meta.symptoms.join('; ')]);
  rows.push(['Owner', meta.owner]);
  return rows.map(([k, v]) => `<p><strong>${k}:</strong> ${escape(v)}</p>`).join('\n');
}

// Runbook step markers, for Nova's runbook navigator (it reads the steps aloud):
//   1. {human-check} Restart ...     a step a person must confirm before doing it
//                                   -> <li data-human-check="true">
//   <!-- options -->                on the line before a numbered list: pick the one item that
//   1. ...                          applies, not every item in order -> <ol class="options">
// A marker left anywhere else stops the build, so a typo never reaches the data store.
function markSteps(file, out) {
  out = out
    .replace(/<li>(\s*<p>)?\s*\{human-check\}\s*/g, (_m, p) => `<li data-human-check="true">${p ? '<p>' : ''}`)
    .replace(/<!--\s*options\s*-->\s*<ol>/g, '<ol class="options">');
  if (/\{human-check\}/.test(out)) fail(file, '{human-check} must start a list item, e.g. "1. {human-check} Restart ..."');
  if (/<!--\s*options\s*-->/.test(out)) fail(file, '<!-- options --> must be on the line right before a numbered list');
  return out;
}

function html(file, meta, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escape(meta.title)}</title>
<meta name="description" content="${escape(`${meta.doc_type} ${meta.id} for ${meta.service}`)}">
</head>
<body>
<header>
${header(meta)}
</header>
<article>
${markSteps(file, marked.parse(body))}
</article>
</body>
</html>
`;
}

// ---- build ----
const docs = listMarkdown(SRC).sort().map(readDoc);
const ownership = docs.find((d) => d.meta.doc_type === 'ownership');
if (!ownership) fail(SRC, 'no ownership document (doc_type: ownership)');
if (!Array.isArray(ownership.meta.team)) fail(ownership.file, 'the ownership list needs a "team" list of names in its front matter');
const team = new Set(ownership.meta.team);

const ids = new Set();
for (const doc of docs) {
  validate(doc, team);
  if (ids.has(doc.meta.id)) fail(doc.file, `duplicate id ${doc.meta.id}`);
  ids.add(doc.meta.id);
}
// Exactly one current version per runbook.
const byRunbook = Map.groupBy(docs.filter((d) => d.meta.doc_type === 'runbook'), (d) => d.meta.runbook_id);
for (const [rb, versions] of byRunbook) {
  const current = versions.filter((d) => d.meta.status === 'current');
  if (current.length !== 1) fail(rb, `needs exactly one current version, found ${current.length}`);
}

rmSync(OUT, { recursive: true, force: true });
const lines = [];
for (const { file, meta, body } of docs) {
  const folder = DOC_TYPES[meta.doc_type];
  mkdirSync(join(OUT, folder), { recursive: true });
  writeFileSync(join(OUT, folder, `${meta.id}.html`), html(file, meta, body));
  const structData = {};
  for (const k of EXPORTED) if (meta[k] !== undefined) structData[k] = meta[k];
  lines.push(JSON.stringify({
    id: meta.id,
    structData,
    content: { mimeType: 'text/html', uri: `gs://${BUCKET}/corpus/${folder}/${meta.id}.html` },
  }));
}
writeFileSync(join(OUT, 'metadata.jsonl'), lines.join('\n') + '\n');

const count = (t) => docs.filter((d) => d.meta.doc_type === t).length;
console.log(`corpus build: ${docs.length} documents (${count('incident')} incidents, ${count('runbook')} runbooks, ${count('ownership')} ownership) -> ${OUT}`);
if (BUCKET === 'BUCKET') console.log('corpus build: CORPUS_BUCKET not set; metadata.jsonl uses the placeholder gs://BUCKET/');
