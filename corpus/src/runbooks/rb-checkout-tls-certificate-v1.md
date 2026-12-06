---
id: rb-checkout-tls-certificate-v1
doc_type: runbook
runbook_id: rb-checkout-tls-certificate
version: 1
status: current
service: checkout-api
title: "Runbook: checkout TLS certificate expiring or expired (v1)"
date: 2026-12-03
owner: arjun
url: https://wiki.tinkercart.example/runbooks/rb-checkout-tls-certificate?v=1
---

# Runbook: checkout TLS certificate expiring or expired (v1)

**Alert:** none yet. There is no Grafana rule for certificate expiry. You get here from a
calendar reminder 21 days before expiry, a support report of "your connection is not private", or
a failed certificate check by the on-call engineer. Adding a ticket alert is on the list, see
"Background and known issues". If `CheckoutErrorsHigh` or `CheckoutTimeoutsHigh` is firing, a
certificate is not the cause (requests are reaching checkout): use those runbooks instead. **Dashboard:** TinkerCart — shop overview ("Workers: active and
processed" falls towards 0 with no rise in "Checkout error share" when a certificate expires).
**Last reviewed:** 3 Dec 2026 by Arjun. **Related:** `rb-checkout-timeouts`.

## What this alert means

Customers reach checkout at `checkout.tinkercart.example` over HTTPS. The TLS certificate for
that name is issued for 90 days and renewed automatically about 30 days before it ends. TLS ends at
the edge proxy in front of `checkout-api`; the `checkout-api` container itself only speaks plain
HTTP on port 8080 inside our network.

When the certificate is **expired**, browsers show a full-page warning and apps refuse to
connect. Almost nobody pays. Traffic to checkout falls toward zero, so the checkout graphs look
quiet instead of red, and the first sign is often a support message. When it is **expiring**
(under 14 days) the automatic renewal has failed and we have time to fix it quietly.

## First checks (in this order)

1. **Read the expiry date.** From any machine run:
   `echo | openssl s_client -connect checkout.tinkercart.example:443 -servername checkout.tinkercart.example 2>/dev/null | openssl x509 -noout -enddate`
   - More than 30 days left → nothing to do, stop here.
   - 14 to 30 days left → renewal should have run; go to check 2.
   - Under 14 days left, or the date is in the past → this is the incident, go on.
2. **Why did automatic renewal fail?** On the edge host, as Arjun or Meera, run
   `sudo certbot certificates` and then `sudo journalctl -u certbot --since "7 days ago"`. Common
   causes: DNS or port 80 challenge blocked, the renewal timer stopped, rate limits at the
   certificate authority, or the DNS credential used for the challenge was rotated.
3. **Is it only checkout?** Open the main shop site and the admin site in a browser. If every
   name has the same error, the certificate for the whole domain is the problem and the fix
   covers all of them.
4. **What is the real effect now?** Look at "Workers: active and processed" on the dashboard.
   Processed orders falling to near zero with no rise in "Checkout error share" confirms customers are blocked in the browser before they reach us.

## Mitigations

Do these in order. Stop at the first one that gets a valid certificate in front of customers.

1. {human-check} Renew the certificate by running `sudo certbot renew --cert-name checkout.tinkercart.example`
   on the edge host.
   ⚠️ **Confirm with Arjun or Meera before renewing on the production edge host.** Only the
   people with shell access to the edge host and the certificate authority account can run this.
   A failed renewal does not remove the old certificate, so it is safe to try once; do not retry
   in a loop, the authority rate limits repeated failures.
2. Fix what the logs from check 2 said. If the challenge failed, check the DNS record and port 80
   and run step 1 again. If the DNS credential was rotated, ask Arjun for the new one from the
   secret store; never paste it into #incidents.
3. {human-check} Reload the edge proxy so it picks up the new certificate: `sudo systemctl reload nginx`.
   ⚠️ **Confirm with Arjun that the new certificate is in place and the proxy config passes
   `sudo nginx -t` before reloading.** A reload does not drop connections, a restart does. Never
   restart the proxy for this.
4. **Verify.** Run the check from step 1 of the first checks again. The end date must be about
   90 days from today. Then open `https://checkout.tinkercart.example` in a private browser window
   with no warning, and place a test order.
5. **Watch recovery.** Processed orders on "Workers: active and processed" should climb back to its normal daily level within
   10 minutes. Post "certificate renewed, new end date YYYY-MM-DD" in #incidents.
6. **If renewal cannot work within one hour,** Arjun asks the registrar and certificate authority
   for a manually issued certificate and installs it on the edge, then reloads as in step 3. Tell
   the support lead in #support so they can warn customers while this is going on.

### When not to touch the application

Do not restart `checkout-api` or the order workers for a certificate problem. The application is
healthy and does not hold the certificate. A restart changes nothing and cuts off in-flight
charges. Do not disable certificate checking anywhere, and do not tell customers to click
through the browser warning.

### Who holds access

- Edge host shell and the certificate authority account: Arjun (owner), Meera (backup).
- DNS for the domain: Arjun, and Rohan for the payment webhook names.
- Secret store for the DNS challenge credential: Arjun and Priya.
- If none of them answers a page within 10 minutes, page the next person in the rotation, and
  they get access through the break-glass procedure on the wiki. Do not share credentials in chat.

## Escalation

- Certificate and edge: Arjun, then Meera.
- Customer messaging: the support lead in #support, as soon as processed orders have been
  near zero for more than 10 minutes.
- Payments side effects (webhooks from the provider failing with TLS errors): Rohan.
- Everything else about checkout: `rb-checkout-timeouts`.

## Background and known issues

- Certificates last 90 days and renew at 30 days left. The renewal timer runs twice a day on the
  edge host as `certbot.timer`.
- There is no alert on certificate age yet. Suggested: a ticket alert when the probe for
  `checkout.tinkercart.example:443` shows fewer than 14 days left, owner Arjun. Not built.
- An expired certificate hides itself from our graphs: errors do not rise, requests fall. When
  checkout traffic drops with no errors, check the certificate before anything else.
- The payment provider calls our webhook over HTTPS too; an expired certificate stops payment
  confirmations from arriving until it is fixed.
