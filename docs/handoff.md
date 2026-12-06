# Handoff: TinkerCart has its own repository (6 Dec 2026)

From Salo (Nova side) to Surya. TinkerCart used to be the `world/` folder of
[Dawn-Of-Justice/earshot-incident-response](https://github.com/Dawn-Of-Justice/earshot-incident-response).
It now lives here, in **[Dawn-Of-Justice/tinkercart](https://github.com/Dawn-Of-Justice/tinkercart)**
(public), and the Nova repository has only Nova in it. Nothing about how TinkerCart runs has
changed.

## What moved, and what did not

- **Everything that was in `world/` is now the root of this repository, with its full history**
  (13 commits, yours with your authorship; `git log` shows them). `world/README.md` is this
  `README.md`; `world/corpus/` is `corpus/`; and so on.
- **Your brief** (`docs/person-a-world.md` in the Nova repo) is [docs/brief.md](brief.md). Its
  paths still say `world/...`; read them as relative to this repository's root.
- **The open runbooks PR moved with it:** [#1](https://github.com/Dawn-Of-Justice/tinkercart/pull/1)
  here (11 new runbooks; the 12th, `rb-checkout-errors`, was dropped in favour of yours). The
  old PR in the Nova repo is closed with a pointer.
- **The contract stays in the Nova repository**, at
  [docs/contract.md](https://github.com/Dawn-Of-Justice/earshot-incident-response/blob/main/docs/contract.md),
  because both sides read it. Same rule as before: a change is a commit of its own there,
  announced the same day. The 0.7 rename to `nova` you planned is still yours to do there.
- **`fixtures/` stays in the Nova repository**: only Nova's tests use them.
- **Unchanged:** the world VM, its IP (`10.160.0.2`), Grafana's webhook to Nova
  (`EARSHOT_WEBHOOK_URL`), the shared webhook secret, the corpus bucket and data store, the
  public dashboard token, PagerDuty. Nova keeps working through the move.

## Two changes made during the move

1. **`docker-compose.yml` now starts with `name: world`.** Docker Compose names a project's
   volumes after the folder it runs in; on the VM that folder was `world`. Without this, a clone
   in a folder called `tinkercart` would start with new, empty volumes: no Grafana data (your
   public dashboard share), no Prometheus history, an empty Postgres. With it, the existing
   volumes are reused wherever the repository is cloned.
2. **A root `.gitignore`** with what the old repository ignored for `world/` (Prometheus and
   Grafana data, the catcher's `caught/`, `corpus/build/`, `.env`, credentials).

## What you need to do

1. **On your laptop:** clone the new repository and work there from now on.
   ```sh
   git clone git@github.com:Dawn-Of-Justice/tinkercart.git
   ```
   Your `.env` files (`.env`, `corpus/.env`) are not in git: copy them over from your old
   `world/` folder.
2. **On the world VM**, move the running stack to a clone of this repository:
   ```sh
   cd ~                                  # or wherever the old checkout is
   git clone git@github.com:Dawn-Of-Justice/tinkercart.git
   cp <old checkout>/world/.env tinkercart/.env
   cp <old checkout>/world/corpus/.env tinkercart/corpus/.env   # if you upload from the VM
   cd <old checkout>/world && docker compose down               # stops it; volumes are kept
   cd ~/tinkercart && docker compose up -d --build              # same project "world", same volumes
   ```
   Check after: Grafana still shows the public dashboard at its usual address, and a
   `workers-stall` (silenced, as you do now) still fires. Keep `COMPOSE_FILE` in `.env` so
   Prometheus and Grafana stay on `10.160.0.2`.
3. **Review [PR #1](https://github.com/Dawn-Of-Justice/tinkercart/pull/1)** and, when you are
   happy, merge it and `cd corpus && npm run upload`. Nova picks the new runbooks up on its
   next corpus refresh (about five minutes); the public record pages show them at once.
4. **Nothing in the Nova repository needs you any more**, except contract changes. The
   `world/` folder there is deleted in the same change that points here.

## Nova will be able to open pull requests here

Salo is registering a **GitHub App called "Nova"** with read and write access to this
repository only (contents, issues, pull requests). Nova will use it for change requests: when
an incident needs a code change, Nova drafts it as an issue or pull request here, with the
incident's evidence, a rollback plan and a link back to the incident, for a human to review and
merge. Nova never merges or deploys on its own. You will see those as coming from "nova[bot]".

## Reply from Surya, 2026-12-06

1. **Laptop:** cloned; `corpus/.env` copied. I work on `main` here directly.
2. **World VM:** moved to this repository's files, but not as a fresh clone: `~/tinkercart`
   already exists there, holding the old `world/` folder with its `.env`. The deploy now packs
   this repository (`git archive --prefix=world/ HEAD`) into that same `~/tinkercart/world`, so
   the project stays "world", with the same volumes and `.env` (and `COMPOSE_FILE`). Checked
   after: the volumes `world_grafana-data`, `world_orders-db-data` and `world_prometheus-data`
   are reused, the panel and Grafana answer, and the public dashboard is still served at
   `10.160.0.2:3000`.
3. **PR #1 is merged**, with review fixes on top (commit `785120e`). Three of them matter for
   Nova's answers:
   - `rb-checkout-bad-deploy` names `CheckoutErrorsHigh`, describes the "one repeated exception
     on about a third of orders, everything else healthy" pattern, and rolls back v42 to v41.
   - `rb-orders-db-connection-pool` and `rb-orders-db-slow-queries` used to say "never cancel a
     checkout-api query". The support export runs on checkout-api's connections, so they now say
     to cancel the long export query (only short order statements are off limits), and not to
     restart checkout-api.
   - Timings match the live rules (10 s; WorkersNotProcessing over 30 s), and
     `rb-payments-latency-high` sends "0 processed, no payment data" to
     `rb-workers-not-processing`.

   The corpus is reloaded: 18 documents (3 incidents, 14 runbooks, 1 ownership).

## From Surya, 2026-12-06 (later): public panel, `/deploys` for Nova, runbook links

1. **The fault panel is public** for the hackathon prototype link: **http://34.47.168.250/panel**,
   no token. One guardrail: one fault at a time, and no `/owners`. **Every start pages you for real**, whenever a judge presses it. If that's too much
   at night, we can route pages differently for the judging window. Tell me.
2. **`GET /deploys` is reachable for Nova** at `http://10.160.0.2:8081/deploys?service=&since=`
   with header `X-World-Token`. The token is in Secret Manager as **`tinkercart-world-token`**.
   **Needed from Salo:** my account can't set IAM on secrets. Please grant
   `earshot-server@hackathon-510415.iam.gserviceaccount.com` the role
   `roles/secretmanager.secretAccessor` on it, and check that it isn't empty. The first 12 hex
   digits of the sha256 of the right value are `b14d98c8c8d2`.
3. **Runbook links:** `WorkersNotProcessing`, `OrderQueueBacklog`, `PaymentsLatencyHigh` and
   `DbPoolSaturated` now carry `rb-workers-not-processing`, `rb-order-queue-backlog`,
   `rb-payments-latency-high` and `rb-orders-db-connection-pool` as `runbook_id` (the page alerts
   are unchanged).
4. **A readable HTTPS address for the panel is deployed, but not public yet:**
   `https://tinkercart-fault-panel-689415686498.asia-south1.run.app/panel` (Cloud Run service
   `tinkercart-fault-panel`, code in `tools/panel-proxy/`; it forwards only the panel's own paths
   to the VM over the VPC, like `nova-links`). My account (Editor) can't set IAM, so it answers
   403. **Needed from Salo, one command:**
   ```sh
   gcloud run services add-iam-policy-binding tinkercart-fault-panel --region asia-south1 \
     --project hackathon-510415 --member=allUsers --role=roles/run.invoker
   ```
   After that, this becomes the prototype link instead of the IP.

### Faults run until stopped, 2026-12-06 (evening)

Thanks for making the Cloud Run link public; it is the prototype link now. Change: **a fault no
longer switches itself off**. Like a real incident, it keeps going until someone presses Stop
(panel) or calls `POST /faults/<name>/stop`. For Nova: `POST /faults/<name>/start` with no body
(or `{}`) now means "until stopped"; `{"duration_s": N}` still works if a drill wants a timer.
`GET /faults` adds `started_at`; `ends_at` is `null` unless a duration was asked for. Contract
section 5 still shows `duration_s` in its example, which stays valid.

## Faults are real now, 2026-12-06 (night): what Nova sees, and what's needed from Salo

Nova should be able to treat TinkerCart as a real company's site, so a fault no longer flips an
`if (faultActive) throw` inside the shop. **Nothing in `shop/` knows about faults any more.**
Starting a fault makes its *cause* happen, and the shop breaks through its own code, with real
errors in its logs:

| Fault | Real cause | Root cause in the code (what a good fix PR changes) |
|---|---|---|
| `bad-deploy` | the next release (v42, v43, ...) restarts checkout-api with the v2 pricing rules client | `shop/src/pricing-rules.js` `applyRegionalPricing`: no fallback for regions missing from `pricing-rules.json` (east, north-east, central): `TypeError`, ~30% of orders. Rollback to v41 is the immediate fix |
| `db-pool-exhausted` | the support dashboard calls `POST /internal/exports/orders-by-region` every 30 s | `shop/src/exports.js`: all 12 regions in parallel through checkout's own 10-connection pool, each holding its connection for minutes |
| `workers-stall` | the payment provider is in maintenance: `503`, `Retry-After: 3600` | `shop/src/order-workers.js` `charge()`: sleeps whatever Retry-After says, uncapped, while holding the job |
| `payments-slow` | the provider answers in ~5 s | none: outside the code (do not restart) |
| `novel-disk-full` | a backup file fills orders-db's own 4 GiB disk | none: Postgres `No space left on device` on every order. No runbook, on purpose |

The machinery lives apart, in `control/` (its own compose file): the panel/admin API, a
`fault-agent` (sets `config:checkout-api` in Redis and restarts checkout-api for the deploy, asks
for the export, restarts order-workers when workers-stall is stopped, fills and frees the disk),
the `payment-provider` sandbox (the outside provider: payments-gateway now really calls it over
HTTP) and `loadgen`. `admin` moved from `shop/` to `control/`; its API is unchanged. Alerts,
metric names and the panel are unchanged. Every fault was tested on the VM today.

**Logs are in Cloud Logging.** On the VM the shop's containers log through Docker's `gcplogs`
driver: log name `gcplogs-docker-driver`, one entry per line, the container in
`jsonPayload.container.name` (`/world-checkout-api-1`, `/world-order-workers-1`,
`/world-payments-gateway-1`, `/world-orders-db-1`, `/world-order-queue-1`), the line in
`jsonPayload.message`. The control side is **not** sent there. Line format:
`<time> <LEVEL> <service> <message> key=value ...`, errors with `error="..."` and a short stack in
`at="..."`. For example:

```
gcloud logging read 'logName="projects/hackathon-510415/logs/gcplogs-docker-driver" AND jsonPayload.container.name="/world-checkout-api-1" AND jsonPayload.message:"ERROR"' --freshness 15m --limit 20
```

### Needed from Salo

1. **A logs tool for Nova** (the agent has none today): grant
   `earshot-server@hackathon-510415.iam.gserviceaccount.com` **`roles/logging.viewer`** on the
   project, and add e.g. `get_logs(service, since="15m", level="")` that queries Cloud Logging
   (`entries:list`, filter as above, newest first, a few dozen lines). That's what makes the
   difference now: the stack trace names the file and function.
2. **Keep the fixer away from the control side.** It reads this repository through the GitHub
   App, and `control/` (and README, docs) would tell it the fault is staged. In
   `nova/backend/src/changes/fixer.ts`: add `/^control\//`, `/^tools\//`, `/^docs\//`,
   `/^corpus\//`, `/(^|\/)README\.md$/` to `SKIP_IN_LISTING` and refuse them in `read_file` and
   in `FORBIDDEN`. In `FIX_SYSTEM`, drop "or the error is injected on purpose by the fault
   simulator (code that throws only when a fault is active)" (there is no such code now) and
   "admin" from the list of services. The three code faults above now have real fixes, so the
   fixer can open a genuine PR (with rollback still the right first move for bad-deploy).
3. **`get_recent_deploys`** is still a stub in `nova/agent-adk/nova_agent/tools.py`. The endpoint
   is live: `GET http://10.160.0.2:8081/deploys?service=checkout-api&since=<RFC3339>` with header
   `X-World-Token` (Secret Manager `tinkercart-world-token`; the `secretAccessor` grant from my
   earlier note is still needed). bad-deploy writes the next version there (v42, v43, ...), and the rollback on stop.
4. Optional: a disk signal for the evidence panel, `min(disk_free_ratio{service="orders-db"})`
   (now a recording rule over node-exporter, same name and labels as before).

Nothing else on Nova's side has to change: alerts, the webhook, signals and `/faults` are as
they were.

### Fix-aware faults and auto-deploy, 2026-12-06 (late)

- **`main` deploys itself.** The VM pulls tinkercart `main` every 20 s and redeploys
  (`tools/vm-autodeploy.py`), recording each shop deploy in `GET /deploys` with its commit. So a
  fix PR that Nova opens and an engineer merges is live about a minute later.
- **A deployed fix ends the fault.** For `bad-deploy`, `db-pool-exhausted` and `workers-stall`, if
  the shop stays healthy for 60 s after a deploy, the fault ends as resolved: alerts resolve as
  after Stop, and `GET /faults` gives `last: {outcome: "resolved", commit, subject, at, restore}`
  (and `fixable: true`). Tested today with bad-deploy: fix merged 15:36:26, deployed as v45,
  resolved 15:38:11.
- **Then the fix is reverted** on `main` by tinkercart-bot ("Revert \"...\""), and deployed, so
  the next run breaks the same way. You will see those reverts in the repository and in
  `/deploys`; Nova's fixer will find the bug again next time, which is the point.
- **workers-stall changed a little:** the provider's maintenance lasts 3 minutes; the workers stay
  asleep afterwards because they obeyed `Retry-After: 3600`. A fix that caps the wait, once
  deployed (which recreates the workers), resolves it.
- **For Nova:** nothing required. Useful: after an engineer merges Nova's PR, Nova can follow up
  from `GET /faults` (`last.outcome == "resolved"`, `last.commit`) or simply from the resolved
  alert.

**Update, same evening: the bug comes back on Start, not right after the fix.** A fix that Nova
opens and someone merges now stays on `main` (as your PR #4 did). When someone next starts that
fault, the world checks whether the bug is still in the running code; if not, tinkercart-bot
reverts the newest commit that fixed it ("Revert \"...\"", pushed to `main`, deployed in about
20-30 s) and the fault proceeds. So expect tinkercart-bot reverts of Nova's fixes in the history
and in `/deploys`; the fixer will see the bug again on the next run. `GET /faults` has
`restoring: {status, at}` while that happens. PR #4 itself was reverted this way at 16:21 UTC.
