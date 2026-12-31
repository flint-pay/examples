# Headless storefront (Next.js)

> Start a new project with the standalone [Next.js embedded checkout](https://github.com/flint-pay/nextjs-headless-checkout) repository. This copy remains available for existing links and cross-app tests.

The [headless storefront](../storefront/) rebuilt with the Next.js App Router. It is the same fictional coffee roaster, Cedar & Stone, with the same features: a catalog, a cart, and an embedded checkout on your domain with delivery or pickup, discount codes, gift cards (including the gift card check), tips, saved cards, digital wallets, ACH debit, Affirm, and subscription signup with free trials. It adds [loyalty](#loyalty): buyers earn beans on paid orders and spend them on rewards at checkout. Flint hosts no part of the checkout.

This example uses `@flintpay/node` 9.0.0-beta.2 and runs in test mode only.

A payment that needs the buyer to do something more arrives as one pending action, a closed union on `type`: a `url` action is a top-level redirect to the Flint-hosted page, and a `stripe` action runs Stripe.js `handleNextAction`. The buyer returns through `/checkout/[ref]/return`, which only reads the payment. See the [storefront README](../storefront/README.md#credential-boundary).

## How it maps to Next.js

| Where | What it does |
| --- | --- |
| `src/app/` | Pages as server components. Each page reads the session cookie, so every page renders on request. |
| `src/app/checkout/[ref]/*/route.ts` | The JSON routes the checkout page calls, such as `POST /checkout/:ref/pay`. Each file binds one handler from `src/server/checkout-routes.ts`. |
| `src/server/actions.ts` | Server actions behind the store's forms: add to cart, change the cart, start checkout, sign in, sign up, and email verification. They work as plain form posts without JavaScript. |
| `src/proxy.ts` | Security headers, a per-request script nonce for the Content Security Policy, and the session cookie. |
| `src/server/` | Everything that talks to Flint, as in the Hono example: credentials (`flint/auth.ts`), checkouts and the action journal (`flint/checkouts.ts`), the payment engine (`payments/`), sign-in (`identity/`), and SQLite storage (`store/`). |
| `src/components/checkout/controller.ts` | The checkout page's payment state machine, job queue, Stripe form, and gift card check. React renders its snapshot with `useSyncExternalStore`. |
| `src/shared/` | Copy, money formatting, and checkout rules shared by server and client components. |

The server keeps state in SQLite files and process memory, so it runs as one long-lived Node.js server (`next start`), not as serverless functions.

Credentials stay on the server. The browser calls only this app's routes and Stripe.js; it never calls Flint. Stripe.js loads from `js.stripe.com/v3`, the version Flint's Elements guidance is written for.

## Requirements

The same as the [Hono storefront](../storefront/README.md#requirements): Node.js 24 or later, a Flint sandbox with payments set up, and a sandbox test key (`flint_test_...`). Optional capabilities (Affirm, ACH debit, automatic tax, wallets on an HTTPS domain) work the same way.

## Quick start

```bash
cp .env.example .env     # add FLINT_API_KEY and FLINT_SANDBOX_ID
npm ci
npm run setup            # dry run: prints what would be created
npm run setup -- --apply # creates the sample catalog, Bean Club, and checkout settings
npm run dev
```

Open http://localhost:4300. The setup script is the Hono example's plus Bean Club, so a sandbox set up by either works for both.

For production, `npm run build && npm start`. Serve it over HTTPS and see [Before production](../storefront/README.md#before-production).

## Loyalty

Setup creates Bean Club, a loyalty program whose points are called beans: 1 bean for each $1 of goods on a paid order, 250 beans for joining, and two rewards, $5 off for 250 beans and $10 off for 450. Customers join on their first paid order, so a first order earns enough for $5 off the next one. Flint runs the program: it posts points after payment, holds them while a payment is in progress, and takes them back after a refund. See [Loyalty points and rewards](https://developers.withflintpay.com/docs/guides/loyalty?ref=github-examples).

| Where | What the buyer sees |
| --- | --- |
| Home and product pages | How beans work, built from the program and its rewards |
| Checkout summary | What the order earns, from the order's `loyalty.estimated_points` |
| Checkout, "Use your beans" | The buyer's balance and the rewards from `POST /v1/loyalty-reward-previews`, with Use and Remove |
| Confirmation | What the order earned, from `loyalty.earned_points` once Flint posts it, and the new balance for a signed-in buyer |
| Header and Rewards page (signed in) | Balance, the reward catalog, and recent activity, read from `/v1/me` with a customer session |

Who can spend points decides which credential the server uses:

- **A signed-in buyer** whose account is linked to the order's customer. The server applies the reward with its API key, which charges the order's customer.
- **A guest who confirmed their email** with an `identify_customer` code in this checkout. Flint lets only the checkout credential that confirmation returned spend that customer's points.
- **Anyone else** sees one line offering to sign in or confirm their email. Rewards never apply to subscription signups.

Loyalty is optional. With no active program, or a key without `commerce.loyalty.read`, the store looks and works as it does without it. To use it, the key needs `commerce.loyalty.read` (program, rewards, and previews), `commerce.orders.write` (applying rewards), and `customers.sessions.write` (customer sessions for the header balance and the Rewards page); setup also needs `commerce.loyalty.write`. If the sandbox already runs another program, setup leaves it alone and the store shows that program.

## Demo email limits

A sandbox that hasn't gone live emails at most 10 distinct addresses outside your team each UTC day, counting receipts and verification codes. The store says so by the email field, the confirmation page is a full receipt (items, delivery, totals, payment method, and order number), and when Flint won't send a code (`LIMIT_REACHED` with reason `sandbox_email_recipients`) the page suggests a different email as a new buyer, which needs no code.

## Running with the account example

Combined mode works as described in [Headless examples](../README.md#run-both-apps-together-combined-mode). Point both apps at the same identity database and cookie name, and set `ACCOUNT_APP_ORIGIN=http://localhost:4200` here.

## Behind a proxy

Rate limits use the address the nearest proxy appends to `X-Forwarded-For`. Behind a CDN, that's the CDN's address, which many buyers share. When a proxy that overwrites a client address header handles every request, set `TRUSTED_CLIENT_IP_HEADER` to that header, such as `cf-connecting-ip` behind Cloudflare. Leave it unset if the app can be reached without that proxy, or callers could choose their own address. Pages are sent with `Cache-Control: no-transform`, so a CDN leaves them as the app rendered them.

## Tests

| Command | What it runs |
| --- | --- |
| `npm run check` | Type check and unit tests for the server modules |
| `STOREFRONT_ACCEPTANCE=1 npm run test:browser` | Browser journeys against a running copy of this app, a sandbox, and Stripe test mode |

The loyalty journeys need an active program, such as the one setup creates. SF-30 checks what a guest sees. SF-31 pays a first order as a new buyer, confirms the email with a code on the second and applies $5 off, checks that a cart edit takes the reward off, then confirms again, applies it again, and pays; it runs only when you set `STOREFRONT_LOYALTY_EMAIL` to an address in an inbox you control with `{run}` where each run's unique part goes, and `STOREFRONT_CODE_COMMAND` to a shell command that prints the code emailed to `$EMAIL` after `$SINCE`.

The other browser journeys are the Hono example's staging acceptance specs, with the same steps and assertions: browsing and the cart, card payments, declines, 3D Secure, an interrupted payment, a lost pay response, a double click on Pay, pickup with a tip, discounts, and subscriptions with and without a trial. Set `STOREFRONT_BUYER_EMAIL` to an inbox you control if you want to read the emails they cause. The subscription signups use a new `@example.com` address each run, because signing up with an existing customer's email asks for an emailed code first; a separate spec checks that code step. Flint's [card-testing limits](https://developers.withflintpay.com/docs/guides/risk-controls?ref=github-examples#card-testing) allow 3 unsuccessful payments per card per hour, so the decline and 3D Secure journeys pass about three runs an hour; after that, pay returns `429` until the hour passes. Playwright needs a browser: `npx playwright install chromium`.

## Test cards

| To test | Enter |
| --- | --- |
| Successful card | `4242 4242 4242 4242`, any future date, any CVC |
| Declined card | `4000 0000 0000 9995` |
| 3D Secure challenge | `4000 0025 0000 3155` |
| ACH debit | Routing `110000000`, account `000123456789` |

The discount code `WELCOME10` is created by setup.

## Webhooks

Optional, as in the Hono example: `flint listen --forward-to http://localhost:4300/webhooks/flint`, then put the printed `whsec_...` value in `FLINT_WEBHOOK_SECRET`.

## Limitations

The [Hono example's limitations](../storefront/README.md#limitations) apply here too. In addition:

- The checkout page needs JavaScript to take a payment, as the Hono example's does. Browsing, adding to the cart, sign-in, and starting checkout work without it.
- Run one server process. The action journal and payment locks live in local SQLite.
- A guest's confirmed email belongs to one checkout session. When the app replaces the session, for example after a cart edit, a reward the guest applied comes off the order with a notice, because only the confirmed credential can pay with it. The guest confirms their email again, or signs in, to use it.

## Guides

- [Build your own checkout](https://developers.withflintpay.com/docs/guides/headless-checkout?ref=github-examples)
- [Securing a headless checkout](https://developers.withflintpay.com/docs/guides/headless-checkout-security?ref=github-examples)
- [Declines and payment attempts](https://developers.withflintpay.com/docs/guides/declines-and-payment-attempts?ref=github-examples)
- [Build a headless storefront](https://developers.withflintpay.com/docs/guides/headless-storefront?ref=github-examples)
