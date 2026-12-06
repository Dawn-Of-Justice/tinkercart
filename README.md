# TinkerCart

A small online shop built to break on purpose: a checkout API, an order queue, workers, a
database and a payment provider, with Prometheus, Grafana, alert rules, five faults you can
start and stop, and a written history of past incidents, runbooks and ownership.

It is the environment [Nova](https://github.com/Dawn-Of-Justice/earshot-incident-response),
an incident assistant, is built and demoed against: TinkerCart breaks, Grafana pages Nova, and
Nova briefs the on-call engineer from TinkerCart's metrics and records. TinkerCart is
fictional; any resemblance to a real company is accidental.

Built by team TinkerBotics for the *Build with Google Gemini* hackathon. Until 6 Dec 2026 this
lived in the `world/` folder of the Nova repository; its history came along.
Brief: [docs/brief.md](docs/brief.md). Interfaces: [the contract](https://github.com/Dawn-Of-Justice/earshot-incident-response/blob/main/docs/contract.md) (in the Nova repository, shared by both).

## What runs

| Service | Port | What it does |
|---|---|---|
| `checkout-api` | 8080 | `POST /orders` waits up to 10 s for payment confirmation, then `504`; workers skip the abandoned job |
| `order-queue` | – | Redis list of jobs |
| `order-workers` | – (metrics 9101 inside) | take a job, charge it, confirm it |
| `orders-db` | – | Postgres (`orders`, and the append-only `order_events` audit trail) |
| `payments-gateway` | – | TinkerCart's integration with the payment provider (30 s timeout) |
| `orders-db-host-metrics` | – | node-exporter for the orders-db disk (`disk_free_ratio`) |
| `prometheus` | 9090 | scrapes every 5 s |
| `grafana` | 3000 | dashboard "TinkerCart — shop overview" (anonymous view) |

Those are the shop: `shop/` and `docker-compose.yml`. Around it, in `control/` and
`control/docker-compose.control.yml`, is the demo's control side, which is not TinkerCart:

| Service | Port | What it does |
|---|---|---|
| `admin` | 8081, 8082 | world admin API (contract section 5) and the fault panel |
| `fault-agent` | – | makes a started fault's cause really happen in the shop, and undoes it on stop |
| `payment-provider` | – | the outside provider's sandbox: ~140 ms, 1% declined, rare 503 |
| `loadgen` | – | customers: ~5 orders/s with a daily shape, from six regions; retries once after a `504` |

All ports are published on `127.0.0.1` only. Logs are plain lines (`time LEVEL service message
key=value ...`, with a stack trace on errors); on the VM the shop's go to Cloud Logging.

## Run it

```sh
cp .env.example .env   # then put random values in it; COMPOSE_FILE there adds the control side
docker compose up -d --build
docker compose logs -f checkout-api
```

## Faults

Nothing in `shop/` knows about faults. Starting one makes its cause really happen (the
`fault-agent` and `payment-provider` in `control/` do that), so the shop breaks through its own
code, with real errors in its logs, like a real company's incident:

| Fault | Cause | What the shop's logs show | Page | Tickets |
|---|---|---|---|---|
| `workers-stall` | the payment provider goes into maintenance (`503`, `Retry-After: 3600`); the workers' "retry once after Retry-After" has no cap, so each worker sleeps an hour holding its job. Stop restarts order-workers, as on-call would | one `retrying after Retry-After ... retry_after_s=3600` per worker, then silence; checkout `504`s | `CheckoutTimeoutsHigh` | `WorkersNotProcessing`, `OrderQueueBacklog` |
| `payments-slow` | the provider answers each charge in ~5 s; same symptoms, opposite fix (do not restart) | `POST /charge 200 5400ms` in payments-gateway | `CheckoutTimeoutsHigh` | `PaymentsLatencyHigh`, `OrderQueueBacklog` |
| `bad-deploy` | the next release (v42, then v43, ...; written to the deploy history) restarts checkout-api with the v2 pricing rules client (`shop/src/pricing-rules.js`), which has no rules for the regions not yet migrated; stop rolls back to v41 the same way | `TypeError ... at applyRegionalPricing` for ~30% of orders (east, north-east, central), with the new `release=` | `CheckoutErrorsHigh` | – |
| `db-pool-exhausted` | the support dashboard requests the orders_by_region export every 30 s (`shop/src/exports.js`), which runs all regions at once through checkout's pool and holds every connection; stop cancels it | `export orders_by_region started`, then `504 ... pool exhausted` | `CheckoutTimeoutsHigh` | `DbPoolSaturated` |
| `novel-disk-full` | a backup file fills orders-db's disk in ~20 s; stop deletes it | Postgres `could not extend file ...: No space left on device` in every order (500) | `CheckoutErrorsHigh` | `DiskSpaceLow` |

`novel-disk-full` has no runbook, on purpose. It only runs where orders-db has a small disk of
its own (on the VM, `/srv/orders-db`, 4 GiB, from `tools/vm-orders-db-disk.sh`); on a laptop the
agent refuses to fill the disk.

Each fault pages exactly once. Like a real incident, a fault keeps going until someone stops it
(a start through the token API may still pass `duration_s` to make it switch itself off).

**Fix-aware.** `bad-deploy`, `db-pool-exhausted` and `workers-stall` are bugs in `shop/`, so
they can also end the way a real incident does: someone merges a fix to `main`, the VM deploys it
(below), and once customers have been fine for 60 s (checkout p95 under 2 s, under 2% of orders
failing; for db-pool also the pool under 90% averaged over a minute, for workers-stall jobs
moving and a short queue) the fault ends as **resolved**. Meanwhile the card counts it up. The panel shows the commit that fixed
it. The fix stays on `main`. **Every Start puts the bug back first if it is gone**, however and
whenever it was fixed: the admin runs a quick repro check (`control/src/repro.mjs`) on the
deployed code; if the bug is fixed, the deployer finds the newest commit that removed it (the same
check on each shop commit, walking back from `main`), reverts just that commit as tinkercart-bot,
rebuilds only the service it touches, and pushes the revert. Orders break about 20-30 s after
Start instead of at once; the card says so meanwhile. Stop still works as before. `payments-slow` and `novel-disk-full` have no code fix and only end with Stop.

**Control panel.** The admin service serves a page at `/panel`: one card per fault (what
breaks, what it pages, Start/Stop, how long it has been running) and the recent deploys.

- **Public, no token:** **https://tinkercart-fault-panel-689415686498.asia-south1.run.app/panel**
  (the hackathon prototype link: Cloud Run service `tinkercart-fault-panel`, code in
  `tools/panel-proxy/`, forwarding over the VPC), also at http://34.47.168.250/panel (reserved IP,
  firewall rule `allow-tinkercart-panel`). This listener (8082 in the container) only lists,
  starts and stops faults and lists deploys, one fault at a time; a fault runs until someone
  presses Stop. Every start really pages the on-call engineer through Nova.
- **Private, with `WORLD_TOKEN`:** the full admin API on 8081, bound to `127.0.0.1` and to the
  internal `10.160.0.2` (for Nova's `GET /deploys`). Locally, through a tunnel:

```sh
gcloud compute ssh tinkercart-world --zone asia-south1-a --ssh-flag="-N" --ssh-flag="-L 8081:localhost:8081"
# then browse http://localhost:8081/panel
```

To take the public panel down: `PUBLIC_PANEL_PORT=127.0.0.1:8082` in the VM's `.env` and
`docker compose up -d admin`, or delete the firewall rule.

Or use the admin API directly:

```sh
TOKEN=$(grep ^WORLD_TOKEN= .env | cut -d= -f2)
curl -s -H "X-World-Token: $TOKEN" localhost:8081/faults
curl -s -X POST -H "X-World-Token: $TOKEN" -H 'Content-Type: application/json' \
     -d '{}' localhost:8081/faults/workers-stall/start        # runs until stopped
curl -s -X POST -H "X-World-Token: $TOKEN" localhost:8081/faults/workers-stall/stop
```

## Deploy history

`GET /deploys?service=<s>&since=<RFC3339>` on the admin API (header `X-World-Token`), oldest
first. It starts with the releases in `control/src/deploys.js` (the last three match Discord
`#deploys`); `bad-deploy` adds the next checkout-api version when it starts and a rollback
record when it is stopped (not when it times out by itself).

## Alerts

| Rule | Service | Severity | Goes to | Fires when |
|---|---|---|---|---|
| `CheckoutTimeoutsHigh` | checkout-api | page | Nova webhook, copied to Discord #alerts | checkout p95 > 2 s for 10 s |
| `WorkersNotProcessing` | order-workers | ticket | Discord #alerts | 0 jobs processed in 30 s while the queue is not empty, for 10 s |
| `OrderQueueBacklog` | order-queue | ticket | Discord #alerts | queue > 500 for 10 s |
| `PaymentsLatencyHigh` | payments-gateway | ticket | Discord #alerts | payments p95 > 3 s for 10 s |
| `CheckoutErrorsHigh` | checkout-api | page | Nova webhook, copied to Discord #alerts | > 5% of orders fail with a 5xx other than 504, for 10 s |
| `DbPoolSaturated` | orders-db | ticket | Discord #alerts | any client's connection pool > 90% in use, for 10 s |
| `DiskSpaceLow` | orders-db | ticket | Discord #alerts | orders-db volume < 10% free, for 10 s |

`CheckoutErrorsHigh` leaves out 504s, so a timeout fault never pages twice. The Discord webhook URL goes in `.env`
as `DISCORD_ALERTS_WEBHOOK_URL` (a secret; until it is set, ticket deliveries fail harmlessly).

### The page in detail

Provisioned from `grafana/provisioning/alerting/`: the rule, the `earshot` webhook contact
point (HMAC-SHA256 over `timestamp:body`, headers `X-Grafana-Alerting-Signature` and
`X-Grafana-Alerting-Timestamp`) and the policy (`severity=page` to Nova and a copy to
`#alerts`, grouped by `alertname, service`). Nova briefs only from its webhook, so there is
still one briefing per fault. `workers-stall` fires it about 40-50 s after the fault starts (the
waits are short on purpose, for demo pacing; real teams often hold 2-5 min to avoid false pages);
the resolved message follows about 1.5 minutes after `stop`.

To test without Nova, run the request catcher on Nova's port (only where Nova is not the
webhook target, e.g. a laptop); it saves each request
to `caught/` and says which string was signed:

```sh
docker compose --profile catcher up -d request-catcher
docker compose logs -f request-catcher
docker compose --profile catcher stop request-catcher   # before starting Nova
```

## Corpus (TinkerCart's written history)

Markdown with front matter in `corpus/src/` is the one source of truth. The build checks every
document against contract section 3 and writes HTML plus `metadata.jsonl` to `corpus/build/`.

```sh
cd corpus
npm install
cp .env.example .env     # project, bucket, data store ids (no secrets)
npm run build            # validate and build only
npm run setup            # once: bucket + data store (safe to re-run)
npm run upload           # build, sync to gs://$CORPUS_BUCKET/corpus/, import with FULL
npm run inspect          # apps, schema, documents in the store
```

Runbook step markers, for Nova's runbook navigator (it reads the numbered steps aloud):

- `1. {human-check} Restart ...` starts a step a person must confirm before doing it
  (`<li data-human-check="true">`). Add a `⚠️ **...**` sentence saying what to confirm: Nova
  reads that sentence as the check.
- `<!-- options -->` on its own line before a numbered list: pick the one item that applies,
  not every item in order (`<ol class="options">`). Say so in a sentence above the list too.

A marker anywhere else stops the build.

An import of the first six documents took about 7 minutes. Reload well before a joint run,
and tell B each time.

## On the cloud VM

**Deploys: `main` is what runs.** `tools/vm-autodeploy.py` is an always-on systemd service
(`tinkercart-autodeploy`, installed once with `tools/vm-autodeploy-install.sh` in
`~/tinkercart/world`, a checkout of this repository); it checks `main` every 20 s and wakes at once
when a Start needs a bug put back. When `main` moves it resets to it, runs
`docker compose up -d --build`, and records one deploy per shop service whose code changed
(`GET /deploys`, with the commit). A merge is live about a minute later; nobody copies files to
the VM any more. Logs: `journalctl -u tinkercart-autodeploy -f`. Putting a bug back pushes a
revert, which needs `TINKERCART_GITHUB_TOKEN` in the VM's `.env` (fine-grained, this repository
only, Contents: read and write); it is set. The tag `fault-baseline` marks a commit with all three
bugs.

The world runs on the Compute Engine VM `tinkercart-world` (`asia-south1-a`). From a laptop,
open a tunnel and browse to http://localhost:3000:

```sh
gcloud compute ssh tinkercart-world --zone asia-south1-a --ssh-flag="-N"   --ssh-flag="-L 3000:localhost:3000" --ssh-flag="-L 9090:localhost:9090"   --ssh-flag="-L 8080:localhost:8080" --ssh-flag="-L 8081:localhost:8081"
```

(`--ssh-flag` rather than `-- -N -L ...`, because PowerShell swallows a bare `--`.)

### How the VM is wired to Nova (contract section 0)

The VM's `.env` (never in git) has, on top of the random secrets:

- `GRAFANA_WEBHOOK_SECRET`: copied from Secret Manager, `earshot-grafana-webhook-secret`. If it
  changes there, copy it again and run `docker compose up -d --force-recreate grafana`.
- `EARSHOT_WEBHOOK_URL=http://10.160.0.3:3001/hooks/grafana`: Nova's VM.
- `COMPOSE_FILE=docker-compose.yml:docker-compose.vm.yml`: also publishes Prometheus on
  `10.160.0.2:9090` for Nova, never on `0.0.0.0`.
- `DISCORD_ALERTS_WEBHOOK_URL`: the "Grafana" webhook in `#alerts`.

Every `page` alert now reaches Nova, which pages the on-call engineer through PagerDuty: warn
the team before starting a fault.
