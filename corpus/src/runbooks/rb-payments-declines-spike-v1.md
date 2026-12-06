---
id: rb-payments-declines-spike-v1
doc_type: runbook
runbook_id: rb-payments-declines-spike
version: 1
status: current
service: payments-gateway
title: "Runbook: payments declines spike (v1)"
date: 2026-12-03
owner: rohan
url: https://wiki.tinkercart.example/runbooks/rb-payments-declines-spike?v=1
---

# Runbook: payments declines spike (v1)

**Alert:** none yet. There is no Grafana rule for declines; people notice it from the dashboard,
from support, or from a failed-order complaint. Adding `PaymentsDeclinesHigh` is an open
suggestion (see "Background and known issues"). **Dashboard:** TinkerCart — shop overview, plus
Prometheus on port 9090 for the queries below.
**Last reviewed:** 3 Dec 2026 by Meera. **Related:** `rb-payments-latency-high`,
`rb-payments-provider-outage`, `rb-checkout-timeouts`, `inc-2026-019`.

## What this alert means

Customers press Pay and are told their card was declined, in numbers well above normal. In normal
times about 1 payment in 100 is declined (1%): wrong card numbers, empty accounts, banks being
careful. A spike means 3% or more of charges declined for ten minutes or longer.

A decline is the bank or the provider answering "no" (HTTP 402, worker log "issuer declined").
The provider is up and answering quickly. This is different from slow charges or 503s, which
are covered by `rb-payments-latency-high` and `rb-payments-provider-outage`.

Three causes look the same from the graph: the **provider** changed something (their fraud rules,
a bank outage on their side), **our fraud rules or checkout** changed what we send, or we have a
**bug** in how we build the charge. **Find out which before changing anything.** Never retry
declined charges automatically: it makes customers look like card testers and raises declines.

## First checks (in this order)

1. **How big is it?** In Prometheus run this query for the decline share over five minutes:
   `sum(rate(payments_request_duration_seconds_count{outcome="declined"}[5m])) / sum(rate(payments_request_duration_seconds_count[5m]))`
   - Under 3% → normal noise, stop here and write the number in #alerts.
   - 3% to 10% → a real spike, go on.
   - Above 10%, or above 30% in one minute → treat it as urgent and tell Rohan immediately.
2. **When did it start?** Look at the graph and write down the minute it started. Everything
   after depends on that time.
3. **Recent deploys.** Check for a deploy of `checkout-api`, `order-workers` or
   `payments-gateway` in the hour before that minute.
   - A deploy lines up with the start → suspect our bug. Read the diff for how the amount, the
     currency and the order id are put into the charge request, then go to mitigation 3.
4. **Provider status page and provider messages.** Read the provider's status page and Rohan's
   inbox of provider notices. A provider incident, a bank outage or a fraud-rule change on their
   side that matches the start time → the cause is the provider.
5. **Worker logs.** Run `docker compose logs --since 15m order-workers` and look at the reason
   text on failed jobs.
   - "issuer declined" on a spread of different customers → banks or the provider declining.
   - The same decline reason on every order, or declines on very small or very large amounts only
     → a rule, ours or theirs.
   - "payment gateway timeout" or 503s instead of "issuer declined" → this is not declines, it
     is `rb-payments-provider-outage`.
6. **Who is being declined?** Ask support in #support whether the declined customers share
   something: one bank, one card network, one country, a new promo, a high basket value. Tell Rohan
   what they say.

## Mitigations

Pick the one that matches what the first checks found. These are alternatives, not steps to do
in order. None of them involves restarting anything.

<!-- options -->

1. **Provider side (their fraud rules or a bank outage):** Rohan contacts the provider support
   channel with the start time, the decline share, and five example order ids with the reason
   text. Ask whether a rule or a bank route changed. Do not change our code or our rules while you
   wait. Tell support to say "your bank is declining the payment, please try another card or try
   again later", not "our shop is broken".
2. {human-check} **Our fraud rules too strict:** loosen or switch off the specific rule that is
   declining, in the fraud settings of the provider dashboard.
   ⚠️ **Confirm with Rohan before changing any fraud rule.** Loosening a rule lets real fraud
   through. Change one rule at a time, note the time of each change in #incidents, and watch the
   decline share for ten minutes before the next change.
3. {human-check} **Our bug (deploy lines up):** roll back the deploy that started it.
   ⚠️ **Confirm with the owner of the service that was deployed, and with Rohan, before rolling
   back.** Arjun owns `checkout-api` and Priya owns `order-workers`. Roll back only if the timing
   lines up and checks 4 and 5 found nothing on the provider's side. After the rollback the decline
   share should be back under 2% within five minutes.
4. **Card testing attack (many small charges, many different cards, one IP range):** this is fraud
   against us, not a failure. Rohan asks the provider to enable stricter screening, and Arjun
   rate limits `POST /orders` from the offending addresses. Do not refund or cancel by hand.

### When not to retry declined charges

Never retry a declined charge from our side, and tell support not to ask customers to try
five times. Repeated declines on the same card raise the decline rate and can get our merchant
account flagged. Declines are also not the same as errors: a declined order is final (the worker
marks it failed), the customer needs another card. Do not restart the workers for declines. It
fixes nothing and cuts off charges that are in flight (`inc-2026-019`).

### What to tell the provider

When Rohan contacts the provider, include: the start time in UTC, the decline share before and
now, the reason texts, five example order ids (never card numbers), and whether we deployed
anything. Ask three things: did a fraud rule or a route change, are other merchants affected,
and when will they update us. Write the provider's answer in #incidents as it comes in.

## Escalation

- Payments and the provider: Rohan, then Meera.
- A deploy of `checkout-api`: Arjun, then Meera. A deploy of `order-workers`: Priya, then Arjun.
- Customers complaining in numbers, or declines above 10%: tell the support lead in #support.
- Suspected fraud or card testing: Rohan, and tell Arjun as owner of the checkout endpoint.

## Background and known issues

- The simulated and the real provider both answer a decline with HTTP 402 and "issuer declined".
  The worker records it as outcome `declined` on `payments_request_duration_seconds`, separate
  from `ok` and `error`. Use this label rather than counting log lines.
- Normal is about 1%. It rises a little on payday and during promos. Do not treat 2% as a spike.
- There is no alert for declines yet. Suggested rule: decline share above 3% for 10 minutes,
  ticket severity, owner Rohan. Not built.
- The charge call has no idempotency key yet (`inc-2026-019` action item 5), so do not resend a
  declined charge by hand.
