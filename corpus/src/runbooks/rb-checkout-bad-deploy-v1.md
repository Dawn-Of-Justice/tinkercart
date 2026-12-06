---
id: rb-checkout-bad-deploy-v1
doc_type: runbook
runbook_id: rb-checkout-bad-deploy
version: 1
status: current
service: checkout-api
title: "Runbook: rolling back a bad checkout-api deploy (v1)"
date: 2026-12-02
owner: arjun
url: https://wiki.tinkercart.example/runbooks/rb-checkout-bad-deploy?v=1
---

# Runbook: rolling back a bad checkout-api deploy (v1)

**Alert:** `CheckoutErrorsHigh` (more than 5% of orders failing with a 5xx other than 504), or
less often `CheckoutTimeoutsHigh`, that began within about 30 minutes of a `checkout-api` deploy.
Start from `rb-checkout-errors`; it sends you here when a deploy lines up.
**Dashboard:** TinkerCart — shop overview.
**Last reviewed:** 2 Dec 2026 by Arjun. Next review: March.

## What this means

A new version of `checkout-api` went out and customers are failing since. The deploy is
**one suspect, not a finding**. In `inc-2026-014` the deploy (v38) was a coincidence: the team
rolled it back, nothing changed, and 15 minutes were lost before anyone looked at the workers.
Prove the timing and rule out the dependencies first, then roll back once.

How deploys work here: each release is built into the image `tinkercart-shop:v<N>` and tagged
`tinkercart-shop:latest`. The compose file runs `latest`, and the workers and other services use
the same image. A deploy recreates **only** `checkout-api`, and so does a rollback.

## First checks (in this order)

1. **When did the current `checkout-api` start?** Run
   `docker inspect -f '{{.State.StartedAt}}' $(docker compose ps -q checkout-api)`. The
   deploy list in #deploys has the version and time of the last release.
   - Started **before** the problem began by more than an hour → it is probably not the deploy.
     Stop and use `rb-checkout-timeouts` or `rb-checkout-errors`.
   - Started within about 30 minutes before the first errors → the deploy is a suspect.
2. **Is it only checkout-api?** On the dashboard, jobs processed per second and payments p95
   latency should look normal, and `db_pool_in_use / db_pool_size` below 0.9.
   - Workers processing 0, or payments p95 above 3 s, or the pool full → the deploy is not the
     cause. Use `rb-checkout-timeouts`; do not roll back.
   - Everything else healthy and only `POST /orders` failing → continue.
3. **What fails, and is it new?** Run
   `docker compose logs --since 30m checkout-api | grep -v " 200 "`. A new error text that
   appears only after the start time, a crash loop (`docker compose ps` shows the container
   restarting) or `/healthz` failing all point at the deploy.
   - The typical bad release: roughly a third of `POST /orders` answer `500` at once (tens of
     milliseconds, no waiting), every failure has the **same** exception, for example
     `TypeError: Cannot read properties of undefined (reading 'currency')` from the pricing
     code, and the queue, workers, payments and database pool all look normal → roll back.
4. **Did the deploy change the orders table?** Ask the deploy author in #deploys. If it did,
   a rollback may not be enough: bring in Meera before rolling back.
5. **Is there a previous version to go back to?** Run `docker images tinkercart-shop`. You need
   the tag before the current one (for example `v41` when `v42` is live).

## Mitigations

Pick one. These are alternatives, not steps to do in order.

<!-- options -->

1. {human-check} **Roll back to the previous image.** First check which version is live by
   comparing `docker inspect $(docker compose ps -q checkout-api) --format '{{.Image}}'` with
   `docker image inspect tinkercart-shop:v41 --format '{{.Id}}'`.
   ⚠️ **Confirm with a second person in #incidents before rolling back.** Say when the deploy
   started, the version you are going back to, and what checks 1 to 3 showed.
   Then run `docker tag tinkercart-shop:v41 tinkercart-shop:latest` (use the real previous
   version) and then `docker compose up -d --no-deps --no-build checkout-api`.
   Name the service every time. **Never run a bare `docker compose up -d`** during an incident:
   it would recreate the workers on the image too.
2. **Fix forward** only if the cause is a one-line config or text change that Arjun has already
   tested and a rollback is not possible (no previous image, or the deploy changed the orders
   table). Say so in #incidents first.
3. {human-check} **Disable the new behaviour** if the deploy added a setting that turns it off,
   for example a value in `.env`.
   ⚠️ **Confirm with the deploy author that the setting is safe to flip live.**
   Then recreate only checkout-api with `docker compose up -d --no-deps checkout-api`.

### Confirm it worked

1. Within 2 minutes, `curl -s localhost:8080/healthz` returns `{"ok":true}` and the container
   has a new start time.
2. Checkout p95 is back under 1 s and the share of 500 and 502 answers is under 1%.
3. A test order goes through, or the next real orders in the checkout log end in `200`.
4. If **nothing changed after the rollback**, stop. The deploy was not the cause. Go back to the
   first checks in `rb-checkout-timeouts`. Do not roll forward and back again.

### When not to roll back

- When workers are processing 0 jobs, payments are slow or the database pool is full. A rollback
  cuts every request that is waiting on a worker at that moment, so it makes a dependency problem
  look worse for a minute, and it proves nothing (`inc-2026-014`).
- When the previous version is also failing; check the log of the version before.

## Escalation

- Rollback decision or fix: Arjun, then Meera.
- Database changes in the deploy: Meera, then Priya.
- Workers or queue behaving oddly after the rollback: Priya, then Arjun.
- More than 10 minutes of failed checkouts: tell the support lead in #support.

## After the rollback

Tell the deploy author, write the version and times in #incidents and #deploys, and block
re-deploys of that version until it is fixed. Record the bad version and the rollback in the
incident write-up.

## Known issues and background

- Deploys here are not blue-green: a deploy or rollback restarts `checkout-api` for a few
  seconds and cuts customers who are waiting on the spinner. They see an error and a retry
  shows the order as already paid if the charge went through. A zero-downtime rollout is a
  planned action item for Arjun.
- Related: `rb-checkout-errors`, `rb-checkout-timeouts`. Past incident: `inc-2026-014` (rolled
  back v38, no effect, the workers were the cause).
