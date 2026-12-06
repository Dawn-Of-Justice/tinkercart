---
id: rb-payments-provider-outage-v1
doc_type: runbook
runbook_id: rb-payments-provider-outage
version: 1
status: current
service: payments-gateway
title: "Runbook: payment provider outage (v1)"
date: 2026-12-03
owner: rohan
url: https://wiki.tinkercart.example/runbooks/rb-payments-provider-outage?v=1
---

# Runbook: payment provider outage (v1)

**Alert:** none specific. You usually arrive here from `PaymentsLatencyHigh` (ticket) or from
`CheckoutTimeoutsHigh` (page) when the provider has stopped answering, or from the provider's
status page. No alert yet for provider errors, see "Background and known issues".
**Dashboard:** TinkerCart — shop overview, panels "Payments p95 latency", "Order queue depth".
**Last reviewed:** 3 Dec 2026 by Meera. **Related:** `rb-payments-latency-high`,
`rb-payments-declines-spike`, `rb-checkout-timeouts`, `inc-2026-019`.

## What this alert means

The payment provider is down or nearly down. Our charge calls fail with HTTP 503 ("provider
temporarily unavailable"), or hang until our 30 second timeout ("payment gateway timeout").
Every order that needs a charge fails or times out, and customers see "something went wrong". Many
tap Pay again, so traffic roughly doubles, which makes things worse for the provider and for us.

A rare single 503 is normal (about 1 charge in 300). An **outage** is 503s or timeouts on most
charges for more than two minutes. We cannot fix the provider. Our job is to protect customers
and orders: stop piling on traffic, tell customers the truth, and recover cleanly afterwards.

## First checks (in this order)

1. **Confirm it is the provider.** Run `docker compose logs --since 5m order-workers` and count
   the failures.
   - Most jobs failing with "payment gateway 503", "payment gateway timeout" or "payment gateway
     unreachable" → provider outage, carry on.
   - Failures are "issuer declined" → that is declines, not an outage, read
     `rb-payments-declines-spike`.
   - Only latency is high and charges still succeed → read `rb-payments-latency-high`.
2. **Provider status page.** Check whether they have posted an incident, and note what they say
   and when it started. Tell Rohan, who holds the provider contacts.
3. **Our own side.** `docker compose ps` should show `payments-gateway`, `order-workers` and
   `order-queue` all running. The database pool (`db_pool_in_use / db_pool_size`) should be below
   0.9. If a service of ours is down, fix that first with its own runbook.
4. **How bad is customer impact?** Look at checkout 504s and the queue depth. If checkout has been
   failing for more than 10 minutes, tell the support lead in #support.

## Mitigations

Do these in order. Stop at the first one that is enough; each step makes the next less urgent.

1. Post in #incidents: "Payment provider outage, started at HH:MM UTC, per their status page,
   Rohan leads." Everyone else stays out of the workers.
2. {human-check} Turn on the payments-delay banner by asking the support lead in #support to post it.
   ⚠️ **Confirm with Rohan that this is an outage, not slowness, before asking for the banner.**
   Suggested words: "We are having trouble taking payments right now. Your order is safe. Please
   do not tap Pay again; try again in 30 minutes." The banner is the main way to cut the doubled
   traffic from retries.
3. **Pause retries.** Ask support and any customer-facing channel to tell customers not to retry.
   Tell Arjun, who owns `checkout-api`, to confirm there is no automatic retry in the checkout
   page for failed payments. We have no switch for this yet; do not invent one in production.
4. **Do not restart the workers or the gateway.** See "When not to restart" below. Charges that
   are mid-request when the provider comes back must be allowed to finish.
5. {human-check} If the provider is returning 429s as well, lower worker concurrency from 4 to 2.
   Edit `WORKER_CONCURRENCY` for `order-workers` in `docker-compose.yml` and run
   `docker compose up -d order-workers`.
   ⚠️ **Confirm with Priya or Rohan in #incidents first.** This recreates the workers and cuts
   off charges in flight. Only do it if the provider is rate limiting us.
6. **Hold orders.** Do not cancel, refund or delete orders that are pending. They are either
   never charged (safe to expire) or charged and not recorded (must be reconciled). Which is which
   is not visible from our side until the provider is back.
7. Post a status update in #incidents every 15 minutes, even if it is "no change". Rohan relays
   the provider's updates there.

### Recovery: after the provider is back

1. **Wait for proof, not for the status page.** Look at "Payments p95 latency" under 1 s, and the
   worker logs showing "paid" jobs for ten minutes in a row.
2. **Let the queue drain by itself.** Jobs older than checkout's 10 second window are skipped
   (`worker_jobs_dropped_total` rises), which is correct. Watch "Order queue depth" fall.
   Do not restart the workers to speed it up.
3. {human-check} If you lowered worker concurrency, put it back to 4 only after p95 has been under 1 s
   for ten minutes.
   ⚠️ **Confirm with Priya before putting it back.** It recreates the workers and cuts off any charge
   in flight, so do it when the queue depth is near zero.
4. **Reconcile.** Rohan exports the provider's list of charges for the outage window and compares
   it with orders in `pending` or `failed` state. Every order with a charge and no payment mark
   is refunded or fulfilled. In `inc-2026-019` 212 customers were in that state and it took until
   two days later to close; this is a real cost, so start the reconciliation on the same day.
5. **Tell customers.** Support removes the banner and emails the customers whose orders needed
   reconciliation, with the outcome.
6. **Write up.** Open an incident document within two working days, with the timeline in UTC and
   the number of reconciled orders.

### When not to restart

Never restart `order-workers` or `payments-gateway` during a provider outage. A restart cuts off
charges in flight, so a customer can be charged while the order stays pending. When the workers
start again they take every queued job at the same moment and hit the provider with a retry
burst the moment it comes back, which gets us rate limited and lengthens the outage. This is
exactly what happened in `inc-2026-019`.

## Escalation

- Provider contacts and status: Rohan, then Meera.
- Workers and queue: Priya, then Arjun.
- Checkout and its retry behavior: Arjun, then Meera.
- Database pool trouble: Meera, then Priya.
- Failing for more than 10 minutes: the support lead in #support, for the banner.
- Outage longer than an hour: Rohan asks the provider for a written incident report and an
  expected recovery time, and the on-call engineer tells the whole team in #incidents.

## Background and known issues

- Provider 503s show up on `payments_request_duration_seconds` with outcome `error`, not
  `declined`. There is no alert on that outcome yet. A rule such as "error share above 20% for
  3 minutes" would catch an outage before checkout fails. Not built.
- Workers do not shut down gracefully (`inc-2026-019` action item 4, open).
- Charges have no idempotency key (action item 5, in progress). Until it ships, never resend a
  charge by hand.
- The payments-delay banner is posted by support; engineers have no button for it.
