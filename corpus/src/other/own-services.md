---
id: own-services
doc_type: ownership
service: all
title: Service ownership
date: 2026-11-01
owner: priya
url: https://wiki.tinkercart.example/ownership
team: [arjun, priya, meera, rohan]
---

# Service ownership

Who to wake up, and who to wake up if they don't answer. Owners keep their runbooks
current; if a runbook is wrong, tell the owner, don't just work around it.

Last reviewed 1 Nov 2026 by Priya. Next review: start of February.

| Service | What it is | Owner | Backup | Runbooks |
|---|---|---|---|---|
| `checkout-api` | HTTP API customers hit when they press Pay | Arjun | Meera | `rb-checkout-timeouts`, `rb-checkout-errors`, `rb-checkout-bad-deploy`, `rb-checkout-tls-certificate` |
| `order-queue` | Redis list between checkout and the workers | Priya | Arjun | `rb-order-queue-backlog`, `rb-order-queue-redis-memory`, `rb-checkout-timeouts` (queue section) |
| `order-workers` | Background workers: charge the order, mark it paid | Priya | Arjun | `rb-workers-not-processing`, `rb-workers-crashloop`, `rb-checkout-timeouts` |
| `orders-db` | Postgres, orders table and the finance export | Meera | Priya | `rb-orders-db-connection-pool` (the inc-2026-011 action item, done), `rb-orders-db-slow-queries` |
| `payments-gateway` | Our side of the payment provider integration | Rohan | Meera | provider status page first, then `rb-payments-latency-high`, `rb-payments-declines-spike`, `rb-payments-provider-outage` |

## On-call

- One primary on-call per week, rotating Arjun → Priya → Meera → Rohan. Handover Monday
  10:00 IST in #oncall.
- Pages (`severity=page`) go to the primary. Tickets (`severity=ticket`) land in #alerts and
  are looked at in working hours.
- If the primary hasn't acknowledged a page in 10 minutes, page the owner of the service in
  the alert, then their backup.

## Escalating outside the team

- **Payment provider:** Rohan holds the provider's support contacts. Their status page is the
  first place to look when payments latency jumps.
- **Customer support:** tell the support lead in #support once checkout has been failing for
  more than 10 minutes, so they can post the banner.
