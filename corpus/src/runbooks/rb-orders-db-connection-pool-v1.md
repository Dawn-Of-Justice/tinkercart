---
id: rb-orders-db-connection-pool-v1
doc_type: runbook
runbook_id: rb-orders-db-connection-pool
version: 1
status: current
service: orders-db
title: "Runbook: orders-db connection pool exhausted (v1)"
date: 2026-11-26
owner: meera
url: https://wiki.tinkercart.example/runbooks/rb-orders-db-connection-pool?v=1
---

# Runbook: orders-db connection pool exhausted (v1)

**Alert:** `DbPoolSaturated` (`db_pool_in_use / db_pool_size` above 0.9 for one of the
orders-db clients, checkout-api or order-workers, for 10 s). Severity: ticket. It was the
inc-2026-011 action item. When the pool stays full, checkout waits and `CheckoutTimeoutsHigh`
(severity: page) follows, so you may also arrive here from `rb-checkout-timeouts` check 3, or
from `db update failed` lines in the worker logs. **Dashboard:** TinkerCart — shop overview;
the metric is `db_pool_in_use / db_pool_size`.

This runbook is the action item from inc-2026-011: "write an orders-db runbook".

## What this means

`checkout-api` keeps a pool of 10 connections to `orders-db` and `order-workers` a pool of 5.
When every connection is in use, the next query waits. Checkout cannot even insert the order row,
so after 10 s it answers `504` ("orders-db connection timeout"), sometimes a `500`, p95 sits at
about 10 s, and `GET /orders/:id` gets slow too.

It looks exactly like hung workers from the checkout graph. The difference is that **the queue is
near empty and the workers are fine**. Restarting the workers does nothing here (inc-2026-011).

## First checks (in this order)

1. **Pool use.** Look at `db_pool_in_use / db_pool_size` for `checkout-api` and `order-workers`.
   - Above 0.9 (the alert fires after 10 s of it) → the pool is full. Continue.
   - Below 0.9 → this is not your problem. Go back to `rb-checkout-timeouts`.
2. **Queue and workers.** On "Order queue depth" and "Workers: active and processed": queue near
   0 and workers processing → the workers are not the cause. Do not restart them.
3. **Open a database session.** Run
   `docker compose exec orders-db psql -U tinkercart -d orders`
4. **Count connections by state.** Run
   `SELECT state, count(*) FROM pg_stat_activity WHERE datname = 'orders' GROUP BY state;`
   - Many `active` → long-running queries are holding the pool. Go to check 5.
   - Many `idle in transaction` → something opened a transaction and never closed it. Go to
     check 5, and note the application.
   - Mostly `idle` and the total is near `max_connections` → too many clients, not slow
     queries. Go to mitigation 3.
5. **Find who holds them.** Run
   `SELECT pid, now() - query_start AS running, state, left(query, 80) FROM pg_stat_activity WHERE datname = 'orders' AND state <> 'idle' ORDER BY running DESC;`
   If one query pattern fills most of the list, and it has run for minutes, you found it.
   Known offenders:
   - the finance export (`monthly_orders_export`, runs on the 2nd); see `inc-2026-011`;
   - the support team's export (`/* support export: orders_by_region */`, for example
     `SELECT pg_sleep(...) /* support export: ... */`). It runs through `checkout-api`'s own
     pool, so all 10 `checkout-api` connections show up `active` for minutes on the same query.
   Those connections belong to `checkout-api`, but they are not orders: cancel the export.
   See also `rb-orders-db-slow-queries`.
6. **Recent changes.** Was there a deploy, a new job or an export in the hour before? Ask in
   #incidents.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to
do in order.

<!-- options -->

1. {human-check} **A job or export is holding the pool:** cancel its queries, one `pid` at a
   time, with `SELECT pg_cancel_backend(<pid>);`
   ⚠️ **Meera (or whoever owns orders-db) cancels it; agree in #incidents which query first.**
   Cancel the long-running export query (running for minutes), even when it sits on a
   `checkout-api` connection. Do not cancel short `INSERT`/`UPDATE` statements on orders: they
   are orders about to finish.
   Expect `db_pool_in_use / db_pool_size` back under 0.5 within a minute and checkout p95 back
   under 1 s in 1-2 minutes.
2. {human-check} **Cancel did not work:** end the stuck connection with
   `SELECT pg_terminate_backend(<pid>);`
   ⚠️ **Confirm with Meera in #incidents before terminating.** It rolls back anything that
   connection was doing, and a terminated worker connection can leave an order pending.
   Expect the connection to disappear from `pg_stat_activity` at once.
3. **Too many clients and nothing is slow:** do not restart the database. Tell Meera, and ask
   Arjun whether `checkout-api` can be rolled back if the problem started with its deploy.

### When not to restart anything

Do not restart the workers: the queue is fine and a restart cuts off in-flight charges
(inc-2026-019). Do not restart `checkout-api`: the export keeps running on the database side and
takes the pool again, and the restart throws away the evidence. Do not restart `orders-db`
either; it drops every connection at once and the pool refills with the same slow queries.
The fix is to cancel the query.

## Escalation

- Database: Meera, then Priya.
- Checkout failing for more than 10 minutes: tell the support lead in #support, so they can post
  the banner.
- Finance export involved: tell finance after the incident, and ask Meera to confirm it points at
  the replica.

## Background

- inc-2026-011: the finance export was pointed at the primary instead of the replica after the
  June config cleanup, held every connection for about 20 minutes, and checkout could not insert
  orders. Fixed by pointing it back at the replica.
- Pool sizes today: 10 for `checkout-api` (`DB_POOL_SIZE`), 5 for `order-workers`
  (`WORKER_DB_POOL_SIZE`). A large export on the primary can still fill them.
- Last reviewed 26 Nov 2026 by Meera. Next review: start of February.
