---
id: rb-order-queue-backlog-v1
doc_type: runbook
runbook_id: rb-order-queue-backlog
version: 1
status: current
service: order-queue
title: "Runbook: order queue backlog (v1)"
date: 2026-12-03
owner: priya
url: https://wiki.tinkercart.example/runbooks/rb-order-queue-backlog?v=1
---

# Runbook: order queue backlog (v1)

**Alert:** `OrderQueueBacklog` (queue depth above 500 for 3 min). Severity: ticket, in #alerts.
**Dashboard:** TinkerCart — shop overview, panel "Order queue depth".
**Last reviewed:** 3 Dec 2026 by Priya. Next review: March.

## What this alert means

Jobs are arriving on the queue faster than the workers finish them. The queue is the Redis list
`orders:queue` on `order-queue`: checkout pushes one job per payment attempt and the workers take
the oldest first.

Every job carries a deadline, 10 seconds after checkout put it there. The customer is told 504 at
that moment. Workers skip any job whose deadline has passed, and they skip them very fast, so a
stale backlog empties within seconds once the workers run (about 3,900 jobs in `inc-2026-014`).

That gives the one question that matters: **is the oldest job still inside its 10 seconds?**

- Yes → customers are still being served, only slowly. This is a ticket.
- No → customers are already getting 504s. This is an incident, even though the alert is a ticket.

The usual numbers: about 5 orders a second arrive on a normal day and the 4 workers can finish
roughly 25 a second when payments are healthy (about 150 ms a charge). A backlog with healthy
workers therefore means a traffic surge, not a slow system.

## First checks (in this order)

1. **How deep and how old.** Run `docker compose exec order-queue redis-cli llen orders:queue`
   for the depth. Then run `docker compose exec order-queue redis-cli lindex orders:queue -1`
   to see the oldest job. It is JSON with a `deadline` in milliseconds. Compare it with
   `date +%s%3N` on the VM.
   - `deadline` is in the future → the backlog is live. Continue with check 2.
   - `deadline` is in the past → customers are failing now. Go to "When this becomes a page".
2. **Are the workers taking jobs?** On the dashboard, "Workers: active and processed".
   - Jobs processed per second at or near **0** and the queue is not empty → the workers are
     hung (`WorkersNotProcessing` is probably also firing). Use `rb-checkout-timeouts`,
     check 2 onward. Do not restart on a hunch.
   - Processing at a normal rate → continue.
3. **Payments p95 latency.** Above 3 s → the provider is slow, workers are waiting on it, and
   `PaymentsLatencyHigh` is probably also firing. Do not restart or add workers; see
   `rb-checkout-timeouts`.
4. **Is traffic higher than usual?** Run
   `sum(rate(http_requests_total{service="checkout-api",route="/orders"}[1m]))` in Grafana
   Explore. Normal is about 5 per second, with a daily peak. Several times that → a surge: a
   sale, a campaign or customers retrying after an earlier problem. Ask in #support.
5. **Is the queue still growing, flat, or falling?** Read it twice, one minute apart. Falling
   needs no action: stay with it for 10 minutes and close the ticket.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to do
in order.

<!-- options -->

1. **Falling or already drained:** do nothing. Watch for 10 minutes and note the cause in the
   ticket.
2. **Provider slow:** do not restart or add workers. More workers means more calls to a provider
   that is already struggling, and it can get us rate limited (`inc-2026-019`). Tell Rohan and
   let the queue drain on its own.
3. {human-check} **Surge with healthy workers and healthy payments:** add one more worker
   container instead of restarting the existing one.
   ⚠️ **Confirm with Priya (or Arjun) in #incidents that payments p95 is under 1 s and that the
   provider is not rate limiting us.** Say the queue depth and the traffic rate you saw.
   `docker compose up -d --no-recreate --scale order-workers=2 order-workers`
   Expect the queue to fall within 2 minutes. Never go above 2 containers (8 workers in total)
   without Rohan: that is the number we were limited at in `inc-2026-019`.
4. {human-check} **Workers hung with a live backlog:** restart the workers.
   ⚠️ **Confirm with a second person in #incidents before restarting.** Say what you saw in
   checks 2 and 3: processed per second at 0 and payments p95 normal.
   `docker compose restart order-workers`
   Expect jobs processed per second to recover within seconds.

### Draining safely

- **Never empty the queue by hand** (`DEL orders:queue`, `FLUSHALL`). The jobs inside may belong
  to customers who are still waiting, and the orders would stay pending forever.
- Do not use `LTRIM` or pop jobs to "make room". Skipping stale jobs is what the workers already
  do, much faster than a person can.
- After a scale-up, scale back to one worker container only in a quiet moment, when jobs
  processed per second is low: `docker compose up -d --no-recreate --scale order-workers=1
  order-workers`. Stopping a worker container cuts any charge it is making at that moment,
  because workers do not yet shut down gracefully (action item in `inc-2026-019`).

## When this becomes a page

Treat it as an incident, not a ticket, and tell the primary on-call (see ownership) if any of
these is true:

1. The oldest job's `deadline` is already in the past (customers are getting 504s).
2. `CheckoutTimeoutsHigh` is firing, or checkout p95 is above 2 s.
3. The queue is above 2,000, which is four times the alert threshold, and still growing.
4. It has not started to fall 15 minutes after you began.

Then follow `rb-checkout-timeouts`, and post what you saw in #incidents.

## Escalation

- Workers or queue: Priya, then Arjun.
- Payments or provider rate limiting: Rohan, then Meera.
- Database: Meera, then Priya.
- More than 10 minutes of failed checkouts: tell the support lead in #support.

## Known issues and background

- The `OrderQueueBacklog` alert still links to `rb-checkout-timeouts` in its annotation. This
  runbook is the one to follow once you know the cause is the queue itself.
- A job that sits in the queue longer than 10 s is useless: the customer already has a 504.
  Depth alone overstates the harm, which is why the age check comes first.
- Redis memory use grows with the queue; at very large depths see `rb-order-queue-redis-memory`.
- Related: `rb-checkout-timeouts`, `rb-order-queue-redis-memory`, `rb-checkout-errors`.
  Past incidents: `inc-2026-014` (workers hung, queue to about 3,800), `inc-2026-019`
  (provider slowdown, restarts made it worse).
