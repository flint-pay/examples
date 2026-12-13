# Embedded checkout (Next.js)

A Buy button on your own page that opens Flint's checkout, learns how it ended, and fulfills from a signed webhook. It uses [`@flintpay/js`](https://developers.withflintpay.com/docs/guides/flintpay-js) and the Next.js App Router, in 53 lines of app code.

| File | What it does |
| --- | --- |
| `lib/flint.ts` | Creates the server client from `FLINT_API_KEY` on the first request, so `next build` needs no secrets. |
| `app/api/checkout/route.ts` | The checkout route. It decides what is sold (one catalog item) and creates the checkout. |
| `app/buy-button.tsx` | The Buy button. It opens checkout in a new tab and shows the result when it finishes. |
| `app/page.tsx`, `app/layout.tsx` | The page. |
| `app/api/webhooks/flint/route.ts` | Verifies Flint's webhooks and logs each paid order, where your fulfillment goes. |

The API key stays on the server. The browser calls only this app's route, and Flint's checkout opens in its own tab, where the buyer pays by card, Apple Pay, Google Pay, Affirm, or ACH debit.

This example uses `@flintpay/js` 0.1.0 and runs in test mode only.

## Requirements

- Node.js 24 or later.
- A Flint sandbox that can take card payments, and a sandbox test key (`flint_test_...`) with `checkouts.checkout_sessions.write`, `commerce.orders.write`, and `commerce.products.write` for setup.
- The [Flint CLI](https://developers.withflintpay.com/docs/guides/cli), to receive webhooks locally. Optional.

## Quick start

```bash
cp .env.example .env     # add FLINT_API_KEY
npm ci
npm run setup -- --apply # creates the product and prints FLINT_VARIANT_ID; add it to .env
npm run dev
```

Open http://localhost:4600, press **Buy now**, and pay in the new tab with `4242 4242 4242 4242`, any future expiry, and any CVC. The page shows the order ID when you finish.

To see the webhook, run this in another terminal, set the `whep_...` ID it prints as `FLINT_WEBHOOK_ENDPOINT_ID` in `.env`, and restart `npm run dev`:

```bash
flint listen --forward-to http://localhost:4600/api/webhooks/flint
```

The next payment logs `Order ord_... is paid`.

## Make it yours

- Sell a cart or a signed-in buyer's items: return them from `resolve` in `app/api/checkout/route.ts`, taking the buyer from your own sign-in. See [Signed-in buyers and carts](https://developers.withflintpay.com/docs/guides/embedded-checkout#signed-in-buyers-and-carts).
- Deploy: add your production origin to `APP_ORIGIN`, use a live key, and register the webhook route as an endpoint. See [Going live](https://developers.withflintpay.com/docs/guides/embedded-checkout#going-live).

## Checks

```bash
npm run check   # types and unit tests
npm test        # unit tests: the checkout route against a stand-in for Flint, and the webhook signature check
```
