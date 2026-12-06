---
id: rb-checkout-timeouts-v3
doc_type: runbook
runbook_id: rb-checkout-timeouts
version: 3
status: current
service: checkout-api
title: "Runbook: checkout timeouts (v3)"
date: 2026-10-20
owner: arjun
url: https://wiki.tinkercart.example/runbooks/rb-checkout-timeouts?v=3
---

# Runbook: checkout timeouts (v3)

**Alert:** `CheckoutTimeoutsHigh` (checkout p95 latency above 2 s for 3 min). Severity: page.
**Dashboard:** TinkerCart — shop overview.

## What this alert means

Customers are stuck on the "processing payment" screen. Checkout waits up to 10 seconds for a
worker to confirm the payment, then answers 504 and the customer sees "something went wrong".
Many customers tap Pay again, so traffic roughly doubles while this lasts.

The cause is almost never in checkout itself. It is usually one of: workers not processing,
the payment provider being slow, or the database pool being full. **Find out which before
changing anything.** They look the same from the checkout graph.

## First checks (in this order)

1. **Queue depth and worker throughput** (dashboard: "Order queue depth", "Workers: active and
   processed").
   - Queue climbing **and** jobs processed per second at or near **0** → workers are not
     taking work. Go to check 2 before acting.
   - Queue climbing slowly and workers still processing, just slower → suspect payments.
2. **Payments p95 latency** (dashboard: "Payments p95 latency").
   - **Above 3 s → the provider is slow. Do not restart the workers.** See "When not to
     restart" below. Check the provider status page and tell Rohan.
   - Normal (well under 1 s) **and** workers processing 0 → the workers are hung. Restart them
     (mitigation 1).
3. **Database pool** (`db_pool_in_use / db_pool_size`). Above 0.9 → see inc-2026-011; look for
   a long-running query before touching the workers.
4. **Recent deploys** of `checkout-api` in the hour before the alert. Roll back only if the
   timing lines up *and* checks 1-3 found nothing.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to
do in order.

<!-- options -->

1. {human-check} **Restart the order workers** — only when workers process 0 jobs **and** payments latency is
   normal.
   ⚠️ **Confirm with a second person in #incidents before restarting.** Say what you saw in
   checks 1 and 2.
   `docker compose restart order-workers`
   Expect abandoned jobs to be skipped within seconds and p95 back under 1 s in 1-2 minutes.
2. **Provider slow:** do not restart. Lower worker concurrency if the provider starts rate
   limiting us (429s in the worker logs), let the queue drain on its own, post the
   payments-delay banner via support.
3. {human-check} **Pool full:** cancel the offending query, do not restart workers.
   ⚠️ **Meera (or whoever owns orders-db) cancels it; agree in #incidents which query first.**
   Cancelling the wrong query can fail orders that were about to succeed.

### When not to restart the workers

When payments latency is high. A restart cuts off charges that are mid-request — the customer
can be charged while the order stays pending — and the restarted workers immediately retry
everything at once against a provider that is already struggling. This is what happened in
inc-2026-019.

## Escalation

- Workers or queue: Priya, then Arjun.
- Payments: Rohan (provider contacts), then Meera.
- Database: Meera, then Priya.
- More than 15 minutes of failed checkouts: tell support in #support.

## Change note

v2 → v3 (20 Oct 2026, Arjun): removed "restart the workers" as the first step. During
inc-2026-019 (7 Oct) the timeouts came from a payment provider slowdown; restarting the workers
as v2 said cut 212 charges mid-flight and set off a retry burst that got us rate limited, which
made the outage longer. Restart is now a mitigation, used only after checks 1 and 2 show hung
workers with healthy payments, and only after a second person agrees.
