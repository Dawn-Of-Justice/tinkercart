---
id: rb-order-queue-redis-memory-v1
doc_type: runbook
runbook_id: rb-order-queue-redis-memory
version: 1
status: current
service: order-queue
title: "Runbook: order-queue Redis memory, evictions and connections (v1)"
date: 2026-12-03
owner: priya
url: https://wiki.tinkercart.example/runbooks/rb-order-queue-redis-memory?v=1
---

# Runbook: order-queue Redis memory, evictions and connections (v1)

**Alert:** none yet. We do not export Redis's own metrics, so there is no alert on its memory,
evictions or connections (action item below). `OrderQueueBacklog` is usually the first sign of a
growing queue, and checkout 500s mentioning `OOM` or `max number of clients` are the first sign
of a Redis limit. **Dashboard:** TinkerCart — shop overview ("Order queue depth" only; the rest
is read with `redis-cli`).
**Last reviewed:** 3 Dec 2026 by Priya. Next review: March.

## What this alert means

`order-queue` is a single Redis 7 container that holds the list `orders:queue` plus a few small
keys the fault tooling writes (`fault:<name>` with a TTL). The channel `orders:done` is pub/sub
and keeps nothing. Three things can go wrong:

- **Memory:** a big queue uses memory, about 150 bytes a job. 100,000 stale jobs is only tens of
  megabytes, so memory trouble almost always means a backlog or a stray key, not normal traffic.
- **Evictions:** when a memory limit (`maxmemory`) is set and the policy lets Redis delete keys,
  Redis can throw away **queue jobs or fault flags silently**. Customers get 504s with no error
  anywhere.
- **Connections:** about 10 to 15 clients are normal (checkout-api 2, order-workers about 6,
  admin 1). Redis refuses new ones at `maxclients` (10,000 by default).

Today the container starts with no `maxmemory`, so there is no eviction and the real limit is the
memory of the VM. The other thing to know is that Redis here has **no persistence** (it is
started with `--save "" --appendonly no`). A restart of the container empties the queue.

## First checks (in this order)

1. **Memory and the queue.** Run `docker compose exec order-queue redis-cli info memory`. Read
   `used_memory_human`, `maxmemory_human` and `maxmemory_policy`. Then run
   `docker compose exec order-queue redis-cli llen orders:queue` and
   `docker compose exec order-queue redis-cli memory usage orders:queue`.
   - Normal: under 10 MB used and a queue under about 50.
   - The queue accounts for nearly all the memory → it is a backlog. Use
     `rb-order-queue-backlog`; memory follows the queue down.
   - The queue is small but memory is high → check 2.
2. **Stray keys.** Run `docker compose exec order-queue redis-cli dbsize`. Only a handful of keys
   are expected. Run `docker compose exec order-queue redis-cli --bigkeys` to list the largest.
   - Any big key that is not `orders:queue` → someone or something is writing there. Note the
     key name and ask in #engineering before touching it.
3. **Evictions and rejections.** Run `docker compose exec order-queue redis-cli info stats`.
   Look at `evicted_keys` and `rejected_connections`.
   - `evicted_keys` above 0 and rising → jobs and fault flags are being dropped. This is the
     dangerous one: go to mitigation 2.
   - `maxmemory_policy` is `noeviction` and used memory has reached `maxmemory` → writes fail
     instead, and checkout answers 500 with `OOM command not allowed`. See `rb-checkout-errors`.
4. **Connections.** Run `docker compose exec order-queue redis-cli info clients`. Read
   `connected_clients`, and `redis-cli config get maxclients`.
   - Well above 30, or still climbing → a client is leaking connections. Run
     `redis-cli client list` and count the connections by address to see which container it is.
5. **The host.** Run `docker stats --no-stream order-queue` and `free -m` on the VM. If the
   container is close to the VM's memory, the OOM killer, not Redis, will be what stops it.
6. **Did Redis restart?** `docker compose exec order-queue redis-cli info server` shows
   `uptime_in_seconds`. A low number plus an empty queue and checkout failures means the queue
   was lost: customers waiting at that moment got a 504 and their orders stay pending.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to do
in order.

<!-- options -->

1. **A backlog is the cause:** fix the backlog with `rb-order-queue-backlog`. Used memory drops
   as the queue drains. Do not restart Redis to release memory.
2. {human-check} **An eviction policy is on and keys are being evicted:** switch it to
   `noeviction`.
   ⚠️ **Confirm with Priya (or Arjun) in #incidents before changing the policy.** With
   `noeviction` Redis refuses writes at the limit, so checkout answers 500 instead of jobs being
   dropped silently. That is the safer failure, and it is visible.
   `docker compose exec order-queue redis-cli config set maxmemory-policy noeviction`
   Then set the same value in the compose file, because `config set` is lost on restart.
3. {human-check} **Memory is at a limit that is too low for the load:** raise it for now.
   ⚠️ **Confirm with Priya that the VM has the memory to spare** (check 5), and agree the value.
   `docker compose exec order-queue redis-cli config set maxmemory 512mb`
   Use only what the VM has free. This does not survive a restart; put it in the compose file.
4. {human-check} **A stray big key:** delete it, never the queue.
   ⚠️ **Confirm with Priya and the person who wrote it that the key is not needed.**
   `docker compose exec order-queue redis-cli unlink <key>`
5. {human-check} **One client leaks connections:** restart that service, not Redis.
   ⚠️ **If it is `order-workers`, confirm with a second person in #incidents first**, and follow
   the "when not to restart" rule in `rb-checkout-timeouts`: payments p95 must be normal, because
   a restart cuts charges that are mid-request.
   `docker compose restart checkout-api` for checkout, or `docker compose restart order-workers`.
   Expect `connected_clients` to fall back to about 15.

### When not to restart Redis

Almost always. A restart empties the queue (no persistence) and forgets any active fault flags,
and every worker has to reconnect. Jobs that are still inside their 10 seconds are lost, so those
customers see a 504 and their orders stay pending. The workers' blocking reads used to hang on a
dropped Redis connection and never recover (`inc-2026-014`); that was fixed with a command timeout
and keepalive, but still check afterwards that jobs processed per second is above 0 within a
minute. Restart Redis only if it is down already or the host is out of memory, with a second
person agreeing in #incidents. Use `docker compose restart order-queue`.

## Escalation

- Redis or the queue: Priya, then Arjun.
- Workers or connections from them: Priya, then Arjun.
- Checkout answering 500s: Arjun, then Meera.
- The host out of memory: Priya, then Arjun.
- More than 10 minutes of failed checkouts: tell the support lead in #support.

## Known issues and background

- No Redis exporter, so no alerts on `used_memory`, `evicted_keys` or `connected_clients`.
  Action: add a Redis exporter and ticket alerts for memory above 70% of the limit, any
  evictions, and connections above 100 (Priya, open).
- No `maxmemory` is set today. That means no evictions but also no early warning before the VM
  runs low. A fixed limit with `noeviction` is the target.
- Related: `rb-order-queue-backlog`, `rb-checkout-errors`, `rb-checkout-timeouts`. Past
  incident: `inc-2026-014` (Redis blip left the workers hung).
