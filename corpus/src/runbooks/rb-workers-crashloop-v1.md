---
id: rb-workers-crashloop-v1
doc_type: runbook
runbook_id: rb-workers-crashloop
version: 1
status: current
service: order-workers
title: "Runbook: order workers crash looping (v1)"
date: 2026-11-24
owner: priya
url: https://wiki.tinkercart.example/runbooks/rb-workers-crashloop?v=1
---

# Runbook: order workers crash looping (v1)

**Alert:** no alert of its own yet. You usually arrive here from `WorkersNotProcessing`
(severity: ticket) or `CheckoutTimeoutsHigh` (severity: page), or because someone sees
`order-workers` restarting. **Dashboard:** TinkerCart — shop overview, panel "Workers: active
and processed".

## What this means

The `order-workers` container keeps exiting and Docker keeps starting it again
(`restart: unless-stopped`). Each start takes a few seconds, so jobs are taken in short bursts or
not at all. The queue grows and checkout times out after 10 seconds.

The usual causes are: a bad setting after a change, the workers cannot reach `order-queue`
(Redis) or `orders-db` (Postgres) on startup, or the process ran out of memory. **Read why it
exited before you change anything.** Restarting again only repeats the crash.

## First checks (in this order)

1. **Confirm it is a loop.** Run `docker compose ps order-workers`. A state of `restarting`, or
   an uptime of seconds that keeps resetting, confirms it.
2. **How many restarts, and was it out of memory?** Run
   `docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}} {{.RestartCount}}' $(docker compose ps -q order-workers)`.
   - `true` → the process was killed for memory. Go to mitigation 3.
   - `false` with exit code 1 → the process stopped itself on an error. Read the logs next.
3. **Read the last log lines.** Run `docker compose logs --tail 100 order-workers`. The last
   lines before the crash say why.
   - A connection refused or timeout to `order-queue:6379` → Redis is not reachable. Go to
     check 4.
   - A connection refused, timeout or password error to `orders-db:5432` → Postgres is not
     reachable. Go to check 5.
   - A missing or malformed setting such as `REDIS_URL`, `DATABASE_URL`, `PAYMENTS_URL` or
     `WORKER_CONCURRENCY` → bad configuration. Go to check 6.
4. **Is `order-queue` healthy?** Run `docker compose ps order-queue`; it should say `healthy`.
   If it is not, fix Redis first. The workers will stop crashing on their own once it answers.
5. **Is `orders-db` healthy?** Run `docker compose ps orders-db`; it should say `healthy`. If it
   is, check whether it is out of connections (`rb-orders-db-connection-pool`). If it is not,
   the database is the incident. Call Meera.
6. **What changed?** Look at `git log` for `docker-compose.yml` and the shop code, and ask in
   #incidents who deployed in the last hour. A crash loop that starts at a deploy is almost
   always that deploy.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to
do in order.

<!-- options -->

1. {human-check} **Bad configuration or bad deploy:** put back the last known good setting or
   image, then recreate the workers with `docker compose up -d order-workers`.
   ⚠️ **Confirm with a second person in #incidents which change you are undoing.** Say which
   setting or version you are going back to.
   Expect the container to stay up for more than a minute and jobs processed to rise above 0.
2. **Dependency down (Redis or Postgres):** do not touch the workers. Get the dependency
   healthy, then wait for the next automatic restart. Check that jobs processed rises above 0.
3. {human-check} **Out of memory:** lower `WORKER_CONCURRENCY` from 4 to 2 in `docker-compose.yml`
   and recreate the workers with `docker compose up -d order-workers`. This keeps the workers
   up at half the throughput.
   ⚠️ **Confirm with Priya (or Arjun) before changing concurrency.** Half the workers means a
   longer queue; check that payments latency is normal and the queue is not already large.
   Expect the container to stay up and the queue to drain more slowly.

### When not to just restart again

When the logs show the same error on every start. A manual restart does nothing but add one more
crash, and it cuts off any charge that was mid-request, because workers do not shut down
gracefully yet (inc-2026-019). The v3 rule in `rb-checkout-timeouts` still applies: a second
person agrees before any manual restart.

## Escalation

- Workers or queue: Priya, then Arjun.
- Database not reachable: Meera, then Priya.
- Crash loop for more than 10 minutes, or `CheckoutTimeoutsHigh` firing: tell the primary
  on-call and follow `rb-checkout-timeouts` alongside this one.

## Known issues

- Jobs already in `order-queue` survive a worker crash, but jobs a worker had taken and not
  finished do not come back. After a loop, ask Rohan to reconcile charges against pending
  orders if any charges were in flight (see inc-2026-019).
- A loop right after a Redis restart can also be a hung connection. That case is
  `rb-workers-not-processing`, not this runbook (see inc-2026-014).
- Last reviewed 24 Nov 2026 by Arjun. Next review: start of February.
