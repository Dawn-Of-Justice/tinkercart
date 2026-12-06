---
id: rb-checkout-errors-v1
doc_type: runbook
runbook_id: rb-checkout-errors
version: 1
status: current
service: checkout-api
title: "Runbook: checkout errors (v1)"
date: 2026-09-08
owner: arjun
url: https://wiki.tinkercart.example/runbooks/rb-checkout-errors?v=1
---

# Runbook: checkout errors (v1)

**Alert:** `CheckoutErrorsHigh` (more than 5% of orders failing with a 5xx other than 504).
Severity: page.
**Dashboard:** TinkerCart — shop overview, "Checkout error share".

## What this alert means

Orders are failing outright: the customer taps Pay and gets "something went wrong" at once,
not after a wait. Timeouts (504) are a different alert, `CheckoutTimeoutsHigh`, with its own
runbook. Failing fast usually means checkout itself, or something it writes to, is refusing
the order.

## First checks (in this order)

1. **Recent deploys** of `checkout-api` (`#deploys`, or the deploy history) in the hour
   before the alert. A release a few minutes before the errors started is the most likely
   cause.
2. **The error lines** in the checkout-api log (`POST /orders 500 ...`).
   - The same exception on every failing order (for example a `TypeError`) → a code bug,
     almost always from the latest release.
   - Errors that come from the database → go to check 3.
3. **orders-db.** If the errors are database errors, look at the database pool panel and ask
   Meera to look at the database itself. Do not roll back checkout for a database problem.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to
do in order.

<!-- options -->

1. {human-check} **Roll back the latest checkout-api release** — when a deploy lines up with
   the start of the errors and the errors are one repeated exception.
   ⚠️ **Say in #incidents which version you are rolling back to before you start.**
   Expect the error share to drop within a minute of the rollback finishing.
2. **Database errors:** page Meera (orders-db owner). Do not roll back and do not restart
   checkout; it will not help and hides the evidence.

## Escalation

- Checkout code and releases: Arjun, then Meera.
- Database: Meera, then Priya.
- More than 15 minutes of failed orders: tell support in #support.

## Notes

v1 (8 Sep 2026, Arjun): written after a pricing change failed a share of orders for twenty
minutes before anyone connected it to the release.
