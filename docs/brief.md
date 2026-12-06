> Written when TinkerCart was the `world/` folder of the Nova repository: paths here are relative to that folder. In this repository they are relative to the root.

# Person A — the problem: a company that really breaks

**Your folder:** `world/`. **You own:** the shop, its monitoring, its faults, its written
history, and loading that history into Gemini Enterprise.

**Your goal:** when someone runs `fault start workers-stall`, a real alert reaches Nova
within a few minutes, the graphs show the real symptoms, and the corpus contains a past
incident that looks like it, a current runbook, and an older runbook that disagrees.

The briefing is only as convincing as this world. Hand-written sample alerts would not be.

Read [contract.md](contract.md) first. Everything you expose to Person B is defined there.

---

## Milestone 1 — the first end-to-end slice

Before widening anything, build the thinnest world that runs all the way through: one fault,
one page, six documents, one briefing. It proves the contract and the Gemini Enterprise
unknowns while both are cheap to change. Then build the full world described in the
sections below, in the "Order of work" at the end.

**Milestone 1, in this order:**

1. **Gemini Enterprise with B, first.** Project, billing, edition (Q2), app, data store.
   Import one throwaway HTML document so B can settle Q1 and Q3 while you build.
2. **The shop**, with checkout waiting for its order (contract section 4), plus `loadgen`,
   Prometheus and Grafana. Only the metrics in contract section 4.
3. **One fault: `workers-stall`.** Admin API with `GET /faults`, `POST /faults/<name>/start`,
   `POST /faults/<name>/stop` and `GET /owners`. No CLI wrapper; `curl` is enough.
4. **One paging rule: `CheckoutTimeoutsHigh`**, and the webhook contact point at
   `http://host.docker.internal:3001/hooks/grafana`. Catch one real request, compare it with
   `fixtures/alert-firing.json`, and replace the fixture with the real body if they differ
   (that is a contract change: tell B). This also answers Q5.
5. **Six documents**, loaded into the data store:
   - `inc-2026-014` (August) — checkout timeouts from stalled workers; restarting the workers
     restored service. Its metadata line is already in `fixtures/metadata.sample.jsonl`.
   - `inc-2026-019` (early October) — checkout timeouts during a payments slowdown; the
     restart made it worse. This is why the runbook changed on 20 October.
   - `rb-checkout-timeouts-v2` — superseded; says restart the workers first.
   - `rb-checkout-timeouts-v3` — current; says check queue depth and payments latency first.
   - one near-miss incident: same symptoms, different cause (database pool).
   - `own-services`.
6. **Make it feel like on-call.** The demo should look like a night an engineer remembers,
   not a test harness. Four cheap things do most of that:
   - **The alert storm.** Add the two `ticket` rules this fault trips (`WorkersNotProcessing`,
     `OrderQueueBacklog`) and route `severity=ticket` to a Grafana Discord contact point in
     an `#alerts` channel. Raw red notifications pile up there while Nova posts one calm
     briefing in the incident channel. That contrast is the pitch. (`severity=page` still
     goes only to the Nova webhook.)
   - **A dashboard worth staring at.** Five panels: checkout p95, error share, queue depth,
     workers active and processed rate, payments p95. Traffic with a daily shape and jitter,
     so the lines look lived-in before the fault bends them.
   - **Logs that scroll.** Each service logs one line per request; during the fault
     `docker compose logs -f` fills with `504 upstream timeout order=...`.
   - **Records that read like people wrote them.** Even with six documents: UTC minute
     stamps, a wrong first guess, one terse record, one open action item (see A5).
7. **Joint run** with B: start the fault, see the briefing, stop the fault, see it resolve.

Write the six documents as Markdown with front matter and build them with the script from
A5 from the start: it is small, and it keeps one source of truth as the corpus grows.

**After milestone 1**, in this order: `payments-slow` (it makes the "which check first"
point), `novel-disk-full`, `bad-deploy` with `GET /deploys` and the deploy history,
`db-pool-exhausted`, the remaining alert rules, the full corpus (A5), the `fault` CLI, A7.

**Milestone 1 is done when:** `docker compose up` brings the world up; `workers-stall` fires
`CheckoutTimeoutsHigh` and it clears after stop; the six documents answer a search in the
Gemini Enterprise console.

---

## What to build

### A1. The shop ("TinkerCart")

Three small processes plus a database, in one `docker-compose.yml`:

- `checkout-api` — HTTP: `POST /orders` writes an order row, enqueues a job and **waits for a
  worker to finish it** (10 s timeout, then `504`); `GET /orders/:id`. The wait is what makes
  worker and payment trouble visible to customers (contract section 4). When the wait times
  out, drop that job, so the queue drains and the alert clears soon after a fault stops.
- `order-queue` — Redis (or a table in the database; pick the simpler).
- `order-workers` — take a job, call the payments gateway, mark the order paid.
- `orders-db` — Postgres or SQLite.
- `payments-gateway` — a stub that sleeps a configurable time and sometimes fails.
- `loadgen` — steady fake traffic (e.g. 5 orders a second with some jitter), so the graphs are alive.

Each process exports the Prometheus metrics named in contract section 4. Any language is
fine; Node keeps it the same as Nova.

### A2. Monitoring

- Prometheus scraping every process (port 9090).
- Grafana (port 3000) with one "shop overview" dashboard and **alert rules**, each with the
  labels and annotations from contract section 2.
- One contact point of type webhook → Nova at `http://host.docker.internal:3001/hooks/grafana`
  (not `localhost`, which inside the Grafana container is the container), with the HMAC
  secret and timestamp header from the contract. Provision all of it from files (`grafana/provisioning/`) so it rebuilds
  from nothing.
- Notification policy: group by `alertname, service`; short timings for demos
  (`group_wait 10s`, `group_interval 1m`).

Suggested alert rules. Only the `checkout-api` rules page (contract section 1); the rest are
`ticket`, so one fault gives one briefing:

| `alertname` | `service` | `severity` | Fires when |
|---|---|---|---|
| `CheckoutTimeoutsHigh` | `checkout-api` | `page` | p95 latency > 2 s for 3 min |
| `CheckoutErrorRateHigh` | `checkout-api` | `page` | 5xx share, not counting `504`, > 5% for 2 min |
| `OrderQueueBacklog` | `order-queue` | `ticket` | `queue_depth` > 500 for 3 min |
| `WorkersNotProcessing` | `order-workers` | `ticket` | processed rate = 0 for 2 min while queue > 0 |
| `DbPoolSaturated` | `orders-db` | `ticket` | in-use / size > 0.9 for 2 min |
| `PaymentsLatencyHigh` | `payments-gateway` | `ticket` | p95 > 3 s for 3 min |

### A3. The failure switchboard

The admin API on port 8081 (contract section 5) plus a small CLI wrapper:
`fault start <name>`, `fault stop <name>`, `fault list`.

| Fault | What it does | What shows up |
|---|---|---|
| `workers-stall` | workers stop taking jobs | queue grows, checkout slows, then times out |
| `bad-deploy` | "deploys" a version that fails 30% of requests, and writes a deploy record | error rate jumps right after a deploy |
| `db-pool-exhausted` | holds connections open | pool saturated, latency climbs across services |
| `payments-slow` | payments stub sleeps 5 s | workers slow, queue grows more gradually |
| `novel-disk-full` | a fault with **no** matching past incident or runbook | proves the "cause still open" path |

Two faults (`workers-stall`, `payments-slow`) should look alike at first — queue grows,
checkout slows — and differ only in a second signal. That is what makes the briefing's
"which check first" worth something.

### A4. Deploy history

A table of fake releases served by `GET /deploys`. Seed it with a few weeks of history; the
`bad-deploy` fault appends a new one at the moment it starts.

### A5. The written history (the corpus)

This is the part that takes care. Target: **15-20 incident records, 6-8 runbooks in 2-3
versions each, one ownership list**. Format and metadata are in contract section 3.

How to make it realistic (see [research/incident-practice.md](research/incident-practice.md)):

- **Produce incidents by running the faults.** Run a fault, watch the graphs, write the
  record from what the metrics actually showed. Then the past records match the symptoms
  the system really produces.
- **Vary the authors and the quality.** Some records are thorough, some are five lines.
  Timelines in UTC with minute stamps. Include the wrong first guess ("suspected the
  deploy, rolled back, no change").
- **Separate trigger from root cause**, and list action items with owners, some still open.
- **Plant the conflict the deck promises:** an old incident where restarting workers
  restored service, and a current runbook (v3) that says check queue depth first because a
  restart during a payments slowdown made things worse (and say that in a later incident).
- **Stale guidance:** at least one superseded runbook version stays in the corpus,
  marked `status: superseded`.
- **Near-misses:** 3-4 records that share symptoms but have a different cause, so retrieval
  has to discriminate.
- **No precedent:** nothing about disk space anywhere.
- Invent everything. Never paste real company documents (the hackathon terms forbid
  employer data) and do not copy public postmortems; use them only as patterns.

Layout:

```
world/corpus/src/incidents/*.md      what you write
world/corpus/src/runbooks/*.md
world/corpus/build/                  generated HTML + metadata.jsonl (git-ignored or committed, your call)
world/corpus/tools/build.mjs         md -> html, front matter -> metadata.jsonl
world/corpus/tools/upload.sh         gsutil rsync + documents:import
```

Put the metadata in front matter at the top of each Markdown file; the build script turns it
into the `metadata.jsonl` line. One source of truth.

### A6. Loading into Gemini Enterprise

Steps and exact calls are in [research/gemini-enterprise.md](research/gemini-enterprise.md):
create the data store, upload to Cloud Storage, call `documents:import` with
`dataSchema: "document"` and `reconciliationMode: "FULL"`, mark the filter fields indexable,
connect the store to the app. Indexing takes minutes to hours, so reload early, not right
before a joint run.

### A7. Later: support for the extra features

- **Change investigator:** `GET /deploys` and the metrics API already cover it. Add a
  "last healthy version" field if B asks.
- **Training drill:** the fault API already covers it. Add `GET /faults/history` so a drill
  can replay a past run with the same timings.
- **Scenario scripts:** `world/scenarios/demo.sh` that starts a fault, waits, and stops it,
  for the demo video and for repeatable measurement.

---

## Order of work

1. Agree the contract with B; set up Gemini Enterprise together.
2. Shop + loadgen + Prometheus + Grafana dashboard. Check graphs move.
3. `workers-stall` and `payments-slow`, with their alert rules. Point the webhook at a
   request catcher and compare the payload to `fixtures/alert-firing.json`.
4. First six documents (two incidents, two runbook versions, one near-miss, the ownership
   list) loaded into the data store. Tell B.
5. **Joint run 1:** one fault end to end with Nova.
6. Remaining faults, deploy history, the rest of the corpus.
7. Drill support, scenario scripts.

## Done means

- `docker compose up` in `world/` brings up everything from nothing.
- Each fault fires its alert within 5 minutes and clears after `fault stop`.
- The real webhook payload has every field in contract section 2.
- The corpus builds and uploads with one command, and every document's metadata validates
  against contract section 3.
- B has never had to open a file in `world/` to make Nova work.

## What you do not touch

`nova/`, the Discord bot, prompts, the dashboard. If a briefing is wrong, look at it
together: the cause is either a document (yours) or retrieval and prompting (B's).
