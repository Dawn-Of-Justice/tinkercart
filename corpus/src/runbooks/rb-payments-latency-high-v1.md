---
id: rb-payments-latency-high-v1
doc_type: runbook
runbook_id: rb-payments-latency-high
version: 1
status: current
service: payments-gateway
title: "Runbook: payments latency high (v1)"
date: 2026-12-03
owner: rohan
url: https://wiki.tinkercart.example/runbooks/rb-payments-latency-high?v=1
---

# Runbook: payments latency high (v1)

**Alert:** `PaymentsLatencyHigh` (payments p95 latency above 3 s for 10 s). Severity: ticket,
it lands in #alerts and does not wake anyone. **Dashboard:** TinkerCart — shop overview, panel
"Payments p95 latency".
**Last reviewed:** 3 Dec 2026 by Meera. **Related:** `rb-checkout-timeouts`,
`rb-payments-provider-outage`, `inc-2026-019`.

## What this alert means

Our workers call the payment provider to charge each order. Normally that call takes about 150 ms.
This alert says the 95th percentile of those calls has been above 3 seconds for 10 seconds, so
charges are slow. Workers are not broken: they are busy waiting for the provider.

This alert exists because of `inc-2026-019`. Slow payments came first, checkout timeouts followed
about six minutes later, and the page (`CheckoutTimeoutsHigh`) fired only after customers were
already failing. Treat this ticket as the early warning. If checkout is not failing yet, you have
time to do the right things instead of the fast things.

The slowness is almost always the provider's. Our side can cause it too, so check both before you
decide. **Do not restart the workers for this alert.** See "When not to restart the workers" below.

## First checks (in this order)

1. **Is checkout failing yet?** Open the dashboard and look at checkout p95 and the share of 504s.
   - Checkout p95 above 2 s, or the `CheckoutTimeoutsHigh` page has fired → follow
     `rb-checkout-timeouts` in parallel, and tell the on-call engineer this ticket is the cause.
   - Checkout still healthy → carry on with check 2.
   - Jobs processed per second at or near **0**, with payments p95 normal or showing no data →
     this is not slow payments. The workers are hung: read `rb-workers-not-processing`.
     Slow payments still show charges finishing, just slowly.
2. **Provider status page.** Open the payment provider's status page and read whether they list
   degraded performance. If they do, the cause is found. Write it in #alerts under the ticket.
3. **How slow, and since when.** On the "Payments p95 latency" panel, note the start time and
   the level.
   - Between 3 s and 6 s, steady → the provider is slow but answering.
   - Climbing above 10 s, or charges failing with "payment gateway timeout" in the worker logs →
     the provider is close to an outage. Read `rb-payments-provider-outage` now.
4. **Worker logs.** Run `docker compose logs --since 10m order-workers` and look for HTTP 429.
   A 429 means the provider is rate limiting us, which makes everything slower still.
5. **Is it our side?** Check three things before blaming the provider. First, `db_pool_in_use /
   db_pool_size` above 0.9 means slow database writes after each charge, see `inc-2026-011`.
   Second, a deploy of `order-workers` or `payments-gateway` in the last hour. Third,
   `worker_active` lower than the configured concurrency of 4.
   Payments latency measured by the workers includes only the provider call, so a database or
   deploy problem rarely shows here, but check anyway.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to do
in order. If nothing below fits, do not restart anything: wait and keep watching.

<!-- options -->

1. **Provider slow, no 429s:** do nothing to our services. Post the finding in #alerts, tell
   Rohan, and watch the panel every five minutes. Tell support in #support so they know why
   customers may see a slow "processing payment" screen. Ask support to post the payments-delay
   banner if checkout p95 goes above 2 s.
2. {human-check} **Provider slow and 429s in the worker logs:** lower worker concurrency from 4 to 2 so
   we stay under their rate limit. Edit `WORKER_CONCURRENCY` for `order-workers` in
   `docker-compose.yml`, then run `docker compose up -d order-workers`.
   ⚠️ **Confirm with Rohan or Priya in #incidents first.** Applying this recreates the worker
   containers, which cuts off charges that are mid-request, the same harm as a restart. Only do
   it if the 429s are continuous, and say so in #incidents before you press enter.
   Put the concurrency back to 4 once the provider has recovered and p95 is under 1 s for ten
   minutes.
3. **Provider recovered but latency still high on our side:** this is rare. Check the database
   pool (check 5) and hand over to Meera if it is the pool.
4. {human-check} **Provider confirms an incident and asks us to pause traffic:** this is a provider
   outage, not slowness. Switch to `rb-payments-provider-outage`.
   ⚠️ **Confirm with Rohan that the provider has asked us to stop sending charges.** Pausing
   charges makes every checkout fail, so it is only for an agreed outage.

### When not to restart the workers

When payments latency is high. A restart cuts off charges that are mid-request: the customer can
be charged while the order stays pending. The restarted workers then retry everything at once
against a provider that is already struggling, and get rate limited. This is what happened in
`inc-2026-019`: 212 customers were charged with their order left pending, and the outage lasted
about 40 minutes longer because of the restarts. The same applies to restarting `payments-gateway`.

### What to tell support

Say it in plain words in #support: "Our payment provider is slow. Checkout may take a long time
or fail. Orders are not lost. Please ask customers to wait a few minutes and not to tap Pay
again." If a customer says they were charged and the order shows pending, do not refund by hand:
note the order id and give it to Rohan, who reconciles charges against orders.

## Escalation

- Payments: Rohan (provider contacts), then Meera. Rohan owns the conversation with the provider.
- Workers or rate limiting: Priya, then Arjun.
- Database pool: Meera, then Priya.
- Checkout failing for more than 10 minutes: tell the support lead in #support.
- Provider status page shows nothing and the latency stays above 3 s for 30 minutes: Rohan opens
  a ticket with the provider and attaches the panel screenshot and the worker log lines.

## Background and known issues

- Workers do not shut down gracefully yet. A restart is never free while charges are in flight
  (action item 4 of `inc-2026-019`, still open).
- Charges do not have an idempotency key yet, so a retried charge can bill twice (action item 5 of
  `inc-2026-019`, in progress). Another reason not to restart.
- The alert looks at p95 over one minute. A short provider hiccup of a minute or two will not fire
  it; slow charges that do not reach 3 s will not fire it either.
- Abandoned jobs: when checkout has already answered 504, the worker skips the job instead of
  charging it (`worker_jobs_dropped_total`). A queue that drains by skipping is healthy.
