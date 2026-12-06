---
id: rb-orders-db-slow-queries-v1
doc_type: runbook
runbook_id: rb-orders-db-slow-queries
version: 1
status: current
service: orders-db
title: "Runbook: slow and blocking queries on orders-db (v1)"
date: 2026-11-26
owner: meera
url: https://wiki.tinkercart.example/runbooks/rb-orders-db-slow-queries?v=1
---

# Runbook: slow and blocking queries on orders-db (v1)

**Alert:** none for slow queries. `DbPoolSaturated` (ticket) fires when a pool fills; then start
from `rb-orders-db-connection-pool`. You usually arrive here from `rb-orders-db-connection-pool`,
from `rb-checkout-timeouts` check 3, or because `GET /orders/:id` or order inserts are slow.
**Dashboard:** TinkerCart — shop overview, plus `db_pool_in_use / db_pool_size`.

## What this means

A query on `orders-db` is either running for a very long time, or it is waiting on a lock held by
another session (a blocker). Either way, other queries queue behind it, and a long one can also
hold connections until the pool is full. Known offenders: the finance export
(`monthly_orders_export`, runs on the 2nd; see inc-2026-011) and the support export
(`/* support export: orders_by_region */`, often a `pg_sleep(...)` wait inside it).
If the pool is full and every connection is `active` on the same query, use
`rb-orders-db-connection-pool`.

**Find the right query before you cancel anything.** Cancelling the wrong one can fail orders
that were about to succeed.

## First checks (in this order)

1. **Open a database session.** Run
   `docker compose exec orders-db psql -U tinkercart -d orders`
2. **List the longest running queries.** Run
   `SELECT pid, now() - query_start AS running, state, wait_event_type, left(query, 80) FROM pg_stat_activity WHERE datname = 'orders' AND state <> 'idle' ORDER BY running DESC LIMIT 10;`
   - A query running over a minute that is not a normal order statement (an export, a report,
     a `pg_sleep`) → likely the offender, whichever service's connection it is on. Note its `pid`.
   - Everything is short but many are waiting → look at locks (check 3).
3. **Look for blockers.** Run
   `SELECT pid, pg_blocking_pids(pid) AS blocked_by, left(query, 80) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;`
   If rows come back, the pids in `blocked_by` are the real problem, not the waiting queries.
4. **Is it the finance export?** Is it the 2nd of the month, and does the query text mention
   `monthly_orders_export`, or does it scan the whole `orders` table? If so, it should be on
   the replica. Note that it is on the primary.
5. **Is it checkout's own traffic?** Check "Checkout error share". If errors are on every route
   and the pool is full, also use `rb-orders-db-connection-pool`.
6. **Recent changes.** Ask in #incidents whether anyone ran a migration, a report or a manual
   query in the last hour.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to
do in order.

<!-- options -->

1. {human-check} **Cancel one long-running query:** run `SELECT pg_cancel_backend(<pid>);`
   ⚠️ **Meera (or whoever owns orders-db) cancels it; agree in #incidents which query first.**
   Say the pid, how long it has run and what it is. Cancelling the wrong query can fail orders
   that were about to succeed.
   Expect the row to leave the list in `pg_stat_activity` within seconds and p95 to recover in
   1-2 minutes.
2. {human-check} **Cancel did not work, or a blocker holds locks:** end it with
   `SELECT pg_terminate_backend(<pid>);`
   ⚠️ **Confirm with Meera in #incidents before terminating, and never terminate a short order
   statement first.** It rolls back everything that session was doing.
   Expect the blocked queries to finish right after.
3. **Finance export on the primary:** after cancelling, ask the export's owner not to run it
   again until it points at the replica. Do not rerun it during the incident.
4. **Nothing stands out:** do not guess. Capture the output of check 2 and check 3 in
   #incidents and call Meera.

### When not to cancel

Never cancel a short `INSERT`/`UPDATE` on orders from `checkout-api` or `order-workers`: it is
probably a charge or an order about to finish. A long export or report on one of their
connections is different: that one you cancel. Never restart `orders-db` to clear
locks; it drops every connection at once and rolls back all open transactions.

## Escalation

- Database: Meera, then Priya.
- Checkout failing for more than 10 minutes: tell the support lead in #support.
- If workers are failing with `db update failed`: also tell Priya, so she can check for pending
  orders afterwards.

## Known issues

- The monthly finance export caused inc-2026-011 by running on the primary. It was pointed back at
  the replica, and watching it on the 2nd is part of the on-call handover.
- There is no slow-query alert yet.
- Last reviewed 26 Nov 2026 by Meera. Next review: start of February.
