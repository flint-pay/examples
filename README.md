# Ecommerce templates and checkout examples for Flint Pay

Choose the project that fits your store. Each link opens a standalone repository with source code, setup steps and tests.

[Try the coffee shop in test mode](https://flint.show/) · [Create a Flint sandbox](https://app.withflintpay.com/sign-up?ref=github-examples) · [Read the docs](https://developers.withflintpay.com/?ref=github-examples)

If you already use Stripe, you can [connect an eligible account](https://developers.withflintpay.com/docs/guides/own-stripe-account?ref=github-examples) before your first live Flint payment. You keep your Stripe balance and payouts. [Flint fees](https://withflintpay.com/pricing?ref=github-examples) apply in addition to Stripe fees.

## Start a store

| Preview | Example |
| --- | --- |
| [![Next.js ecommerce starter template](previews/nextjs-ecommerce-starter.png)](https://github.com/flint-pay/nextjs-ecommerce-starter) | **[Next.js ecommerce starter template](https://github.com/flint-pay/nextjs-ecommerce-starter)**<br>Start with a print shop, choose a size and add two prints to one cart.<br>[View setup and code](https://github.com/flint-pay/nextjs-ecommerce-starter) · [Read the guide](https://developers.withflintpay.com/docs/guides/shops?ref=github-examples#build-your-own-cart) |
| [![Sell physical products with Lovable](previews/lovable-ecommerce-starter.png)](https://github.com/flint-pay/lovable-ecommerce-starter) | **[Sell physical products with Lovable](https://github.com/flint-pay/lovable-ecommerce-starter)**<br>Use a working mug shop and a prompt to add products to a Lovable site.<br>[View setup and code](https://github.com/flint-pay/lovable-ecommerce-starter) · [Read the guide](https://developers.withflintpay.com/docs/guides/shops?ref=github-examples) |

## Add a cart to your site

| Preview | Example |
| --- | --- |
| [![Framer ecommerce component](previews/framer-ecommerce.png)](https://github.com/flint-pay/framer-ecommerce) | **[Framer ecommerce component](https://github.com/flint-pay/framer-ecommerce)**<br>Drop a product list into Framer and show which items have sold out.<br>[View setup and code](https://github.com/flint-pay/framer-ecommerce) · [Read the guide](https://developers.withflintpay.com/docs/guides/shops?ref=github-examples) |
| [![Webflow shopping cart embed](previews/webflow-ecommerce.png)](https://github.com/flint-pay/webflow-ecommerce) | **[Webflow shopping cart embed](https://github.com/flint-pay/webflow-ecommerce)**<br>Keep your Webflow design and add product links and a cart with a Code Embed.<br>[View setup and code](https://github.com/flint-pay/webflow-ecommerce) · [Read the guide](https://developers.withflintpay.com/docs/guides/shops?ref=github-examples) |

## Keep checkout on your domain

| Preview | Example |
| --- | --- |
| [![Next.js embedded checkout with Stripe Elements](previews/nextjs-headless-checkout.png)](https://github.com/flint-pay/nextjs-headless-checkout) | **[Next.js embedded checkout with Stripe Elements](https://github.com/flint-pay/nextjs-headless-checkout)**<br>Let customers redeem rewards and pay on your own Next.js checkout page.<br>[View setup and code](https://github.com/flint-pay/nextjs-headless-checkout) · [Read the guide](https://developers.withflintpay.com/docs/guides/headless-checkout?ref=github-examples) |
| [![Node.js storefront for pickup and delivery](previews/headless-storefront.png)](https://github.com/flint-pay/headless-storefront) | **[Node.js storefront for pickup and delivery](https://github.com/flint-pay/headless-storefront)**<br>Offer pickup, delivery and subscriptions in a coffee store built with Hono.<br>[View setup and code](https://github.com/flint-pay/headless-storefront) · [Read the guide](https://developers.withflintpay.com/docs/guides/headless-storefront?ref=github-examples) |

## Manage orders after checkout

| Preview | Example |
| --- | --- |
| [![Customer portal for orders and subscriptions](previews/customer-account-portal.png)](https://github.com/flint-pay/customer-account-portal) | **[Customer portal for orders and subscriptions](https://github.com/flint-pay/customer-account-portal)**<br>Let buyers track a delivery, pay an invoice or update a subscription after checkout.<br>[View setup and code](https://github.com/flint-pay/customer-account-portal) · [Read the guide](https://developers.withflintpay.com/docs/guides/headless-customer-accounts?ref=github-examples) |
| [![Node.js webhooks for paid orders](previews/node-webhook-receiver.png)](https://github.com/flint-pay/node-webhook-receiver) | **[Node.js webhooks for paid orders](https://github.com/flint-pay/node-webhook-receiver)**<br>Record a paid order once, even if the webhook arrives twice.<br>[View setup and code](https://github.com/flint-pay/node-webhook-receiver) · [Read the guide](https://developers.withflintpay.com/docs/guides/webhooks?ref=github-examples) |

## Add products with an AI coding tool

Already have a website? [Copy a storefront prompt for Cursor, Claude Code or Codex](storefront-prompts.md) to list products and link to a hosted cart while your Stripe links stay in place.

## Before you connect a shop

Start with the sample data where available. Use a dedicated Flint sandbox for checkout tests. Some setup scripts change products or delivery settings. Keep test keys on the server and out of Git. Never include keys, checkout URLs or customer details in an issue.

For a cart that runs without a database or API key, choose the [Next.js starter](https://github.com/flint-pay/nextjs-ecommerce-starter). The embedded checkout and account examples use SQLite and need persistent storage.

## Contribute

Open issues and changes in the repository for the example you use. To update this directory, edit [the catalog](catalog.json), add a preview made with sample data and run `node scripts/catalog.mjs` and `npm test` with Node.js 24 or later.

Existing folder links and [cross-app tests](COMPATIBILITY.md) still work. This directory uses the [Apache 2.0 license](LICENSE). Each standalone project includes its own license.
