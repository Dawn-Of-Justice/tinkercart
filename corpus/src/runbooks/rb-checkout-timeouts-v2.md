---
id: rb-checkout-timeouts-v2
doc_type: runbook
runbook_id: rb-checkout-timeouts
version: 2
status: superseded
service: checkout-api
title: "Runbook: checkout timeouts (v2)"
date: 2026-03-02
owner: arjun
url: https://wiki.tinkercart.example/runbooks/rb-checkout-timeouts?v=2
---

# Runbook: checkout timeouts (v2)

> **Superseded on 20 Oct 2026 by v3.** Kept for history. Do not follow this version.

**Alert:** `CheckoutTimeoutsHigh` (checkout p95 latency above 2 s for 3 min). Severity: page.

## What this alert means

Customers are stuck on the "processing payment" screen. Checkout waits up to 10 seconds for a
worker to confirm the payment, then gives up with a 504. Every minute of this is lost orders.

## First checks

1. **Restart the order workers.** In almost every checkout-timeout incident so far the workers
   were stuck. Restarting them is quick and safe:
   `docker compose restart order-workers`
   Give it two minutes and watch checkout p95 on the shop overview dashboard.
2. If p95 hasn't come down, check whether `checkout-api` was deployed in the last hour and roll
   it back.
3. Still not better after 15 minutes: page Priya (workers) and post in #incidents.

## Mitigations

- Restart workers (above).
- Roll back the last `checkout-api` deploy.

## Escalation

Arjun (checkout-api), Priya (workers). Out of hours, page the owner after 15 minutes.

## Change note

v1 → v2 (2 Mar 2026): made "restart the workers" the first step. In the February incidents the
workers were hung each time and a restart fixed it within minutes.
