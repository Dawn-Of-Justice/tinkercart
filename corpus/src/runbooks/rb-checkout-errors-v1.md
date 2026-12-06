---
id: rb-checkout-errors-v1
doc_type: runbook
runbook_id: rb-checkout-errors
version: 1
status: current
service: checkout-api
title: "Runbook: checkout errors, 5xx rising (v1)"
date: 2026-12-02
owner: arjun
url: https://wiki.tinkercart.example/runbooks/rb-checkout-errors?v=1
---

# Runbook: checkout errors, 5xx rising (v1)

**Alert:** none yet. There is no alert on the checkout error share (action item below). You get
here from a customer or support report ("something went wrong" straight away, not after a long
spinner), from the dashboard, or because `CheckoutTimeoutsHigh` is firing and the status codes
turn out not to be 504. **Dashboard:** TinkerCart — shop overview.
**Last reviewed:** 2 Dec 2026 by Arjun. Next review: March.

## What this alert means

Customers press Pay and get an error **quickly**, within a second or two, instead of waiting on
the spinner. That is the difference from `rb-checkout-timeouts`, where checkout waits 10 seconds
and then answers 504.

`POST /orders` can fail in three ways that are ours or our upstream's:

- **500 "internal error"**: checkout could not write the order to `orders-db` or could not put
  the job on `order-queue`. The cause is on our side.
- **502**: a worker reached the payment provider and it failed (a 503, or unreachable). The
  customer sees "payment failed". The cause is the provider or the path to it.
- **402**: the customer's bank declined. Normally about 1% of orders. This is **not** an error of
  ours and does not count toward the error share.

A 504 is a timeout, not an error: use `rb-checkout-timeouts`.

Normal is well under 1% of `POST /orders` answered 500 or 502 (the provider returns a rare 503 on
its own). Treat **5% for 5 minutes** as an incident. The cause is usually not checkout's code:
find out whether it is the provider, `orders-db`, `order-queue`, or a deploy before changing
anything.

## First checks (in this order)

1. **Which status codes are failing.** In Grafana Explore run
   `sum by (status) (rate(http_requests_total{service="checkout-api",route="/orders"}[5m]))`.
   - Mostly **502** → the payment path. Go to check 2.
   - Mostly **500** → our side. Go to checks 3 and 4.
   - Mostly **504** → this is a timeout. Stop and use `rb-checkout-timeouts`.
   - Only **402** rising → banks are declining. Tell Rohan; there is nothing to fix on our side.
2. **What the workers say.** Run `docker compose logs --since 10m order-workers | grep failed`.
   - `payment gateway 503`, `payment gateway unreachable` or `429` → the provider is failing or
     rate limiting us. Check the provider status page and tell Rohan. **Do not restart the
     workers**; see "When not to restart" in `rb-checkout-timeouts`.
   - No failed lines at all → the workers are fine. Go to check 3.
3. **What checkout says.** Run
   `docker compose logs --since 10m checkout-api | grep "POST /orders 500"`. The text after the
   timing is the real error.
   - `connection terminated`, `timeout exceeded when trying to connect` or `too many clients` →
     the database. Check `db_pool_in_use / db_pool_size` (above 0.9 is `inc-2026-011`; look for a
     long-running query) and tell Meera.
   - `OOM command not allowed` or `max number of clients reached` → Redis. Use
     `rb-order-queue-redis-memory`.
   - `ECONNREFUSED` or `Connection is closed` to `order-queue` or `orders-db` → that container
     is down. Run `docker compose ps` and tell its owner.
   - A new error text you have not seen, with no dependency named → likely the code. Go to
     check 4.
4. **Recent deploys** of `checkout-api` in the 30 minutes before the errors began. If the
   timing lines up and checks 2 and 3 found a dependency that is healthy, use
   `rb-checkout-bad-deploy`.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to do
in order.

<!-- options -->

1. **Provider failing (502):** do not restart anything. Tell Rohan, post the payments-delay
   banner via support, and let customers retry. Retrying is safe: the same order id is treated as
   the same order, so a second tap on Pay does not create a second order.
2. {human-check} **Database refusing connections or pool full (500):** Meera, or whoever owns
   `orders-db`, deals with it; do not restart `orders-db` yourself.
   ⚠️ **Agree in #incidents who is touching the database before anyone does.** Restarting it
   drops every connection that workers are using to mark orders paid.
3. {human-check} **Checkout itself wedged** (`curl -s localhost:8080/healthz` fails, or 500s
   continue with the database and Redis healthy and no recent deploy): restart only the API.
   ⚠️ **Confirm with a second person in #incidents before restarting.** Say which status codes
   you saw and that checks 2 and 3 found no failing dependency.
   `docker compose restart checkout-api`
   Expect the error share back under 1% within a minute. Customers who were waiting at that
   moment see an error; a retry then shows the order as already paid if the charge went through.
4. **Redis out of memory or connections:** follow `rb-order-queue-redis-memory`.
5. **Bad deploy:** follow `rb-checkout-bad-deploy`.

### When not to restart anything

When the 502s come from the provider. A restart of the workers cuts off charges that are
mid-request and sets off a retry burst (`inc-2026-019`), and a restart of `checkout-api` does
nothing for a failure that happens behind it. Also do not restart `checkout-api` just to "see if
it helps" while a database problem is open: the new process reconnects all at once and makes the
pool problem worse (`inc-2026-011`).

## Escalation

- Checkout code or a deploy: Arjun, then Meera.
- Provider errors or declines: Rohan (provider contacts), then Meera.
- Database: Meera, then Priya.
- Redis or the queue: Priya, then Arjun.
- More than 10 minutes of failed checkouts: tell the support lead in #support so they can post
  the banner.

## Known issues and background

- There is no alert on 5xx. Until one exists, an error spike is found by a person looking, or by
  support. Action: ticket alert on `POST /orders` answering 500 or 502 for more than 5% over
  5 minutes (Arjun, open).
- 502s from `payment gateway timeout` are rare because checkout gives up at 10 s before the
  worker's own 30 s limit; if you see them, the provider has been slow for a while.
- Related: `rb-checkout-timeouts` (504s), `rb-checkout-bad-deploy`, `rb-order-queue-backlog`,
  `rb-order-queue-redis-memory`. Past incidents: `inc-2026-011` (database pool), `inc-2026-019`
  (provider slowdown).
