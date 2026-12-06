---
id: rb-workers-not-processing-v1
doc_type: runbook
runbook_id: rb-workers-not-processing
version: 1
status: current
service: order-workers
title: "Runbook: workers not processing (v1)"
date: 2026-11-24
owner: priya
url: https://wiki.tinkercart.example/runbooks/rb-workers-not-processing?v=1
---

# Runbook: workers not processing (v1)

**Alert:** `WorkersNotProcessing` (0 jobs processed over 30 s while the queue is not empty).
Severity: ticket, posted in Discord #alerts. **Dashboard:** TinkerCart — shop overview, panels
"Workers: active and processed" and "Order queue depth".

## What this alert means

The order workers are not finishing any jobs, yet jobs are waiting in `order-queue`. Nothing is
paged yet, but this is the early warning for `CheckoutTimeoutsHigh`: once customers have waited
10 seconds for a worker, checkout starts answering 504. In inc-2026-014 the same condition went
unnoticed for 3 minutes and then cost 31 minutes of checkouts.

The workers can look healthy while doing nothing. `worker_active` stays at 4 even when every
worker is stuck waiting on a dead connection. **Always judge by jobs processed per second, not
by whether the process is up.**

## First checks (in this order)

1. **Is it still happening?** On "Workers: active and processed", look at jobs processed per
   second and "Order queue depth" right now.
   - Processed above 0 again, or queue back at 0 → it cleared on its own. Note the time in
     #alerts and stop here.
   - Processed at 0 and queue above 0 → keep going.
2. **Are the workers running at all?** Run `docker compose ps order-workers`.
   - State `restarting`, or `exited`, or an uptime of only a few seconds → this is a crash loop.
     Go to `rb-workers-crashloop`.
   - State `running` with a long uptime → continue.
3. **Are the workers draining stale jobs?** Look at `worker_jobs_dropped_total`. If it is
   rising, the workers are alive and skipping jobs that checkout already gave up on. That is
   not a hang. Wait one minute and check 1 again.
4. **Payments p95 latency** (dashboard: "Payments p95 latency").
   - **Above 3 s → the provider is slow. Do not restart the workers.** See "When not to
     restart" below, and `PaymentsLatencyHigh`. Tell Rohan.
   - Normal (well under 1 s), or flat with no data because no charges are finishing → continue.
5. **Worker logs.** Run `docker compose logs --tail 50 order-workers`.
   - Repeated `queue error` lines → the workers cannot reach `order-queue`. Check
     `docker compose ps order-queue` and the Redis health check before touching the workers.
   - `db update failed` lines → the database is the problem. See `rb-orders-db-connection-pool`.
   - Nothing logged since the time the processed rate dropped to 0, and `worker_active` still 4
     → the workers are hung, as in inc-2026-014. Go to mitigation 1.
6. **Is checkout hurting yet?** If checkout p95 is above 2 s, or `CheckoutTimeoutsHigh` has
   fired, stop here and follow `rb-checkout-timeouts` from its first checks.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to
do in order.

<!-- options -->

1. {human-check} **Restart the order workers** — only when processed is 0, the queue is above 0,
   the logs are silent and payments latency is normal.
   ⚠️ **Confirm with a second person in #incidents before restarting.** Say what you saw in
   checks 1, 4 and 5, and whether any charges could be in flight right now.
   `docker compose restart order-workers`
   Expect jobs processed above 0 within a minute, and abandoned jobs to be skipped in seconds.
2. **Provider slow:** do not restart. Follow the provider-slow mitigation in
   `rb-checkout-timeouts`, and tell Rohan.
3. **Redis unreachable:** do not restart the workers yet. Get `order-queue` healthy first, then
   check 1 again. Tell Priya if the queue was restarted, because jobs in it are lost.
4. **Crash loop:** follow `rb-workers-crashloop`. Do not restart by hand.

### When not to restart the workers

When payments latency is high, and whenever you cannot say that no charge is in flight. Workers
do not shut down gracefully yet (action item 4 of inc-2026-019), so a restart cuts off charges
that are mid-request and can leave a customer charged with the order still pending. This is
what happened in inc-2026-019.

## Escalation

- Not cleared in 10 minutes, or checkout p95 above 2 s: this is now `rb-checkout-timeouts`.
  Tell the primary on-call.
- Workers or queue: Priya, then Arjun.
- Payments: Rohan, then Meera.
- Database: Meera, then Priya.

## Background

- Lesson from inc-2026-014: hung workers were found only after 15 minutes of looking at the
  wrong thing. This alert and the "Workers: active and processed" panel exist because of it.
- Known gap: there is no liveness check based on jobs processed (inc-2026-014 action item 4,
  still open), so nothing restarts hung workers automatically.
- Last reviewed 24 Nov 2026 by Priya. Next review: start of February.
