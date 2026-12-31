# Add a storefront to an existing site with Cursor, Claude Code or Codex

Choose the prompt for your coding tool. Each one asks for the same small change. Buyers can see your available products, open product pages and use a shared cart hosted by Flint Pay. Your current Stripe links stay in place while you test.

1. [Create a Flint sandbox](https://app.withflintpay.com/sign-up?ref=github-examples-prompts) and [set up a shop](https://developers.withflintpay.com/docs/guides/shops?ref=github-examples-prompts#create-a-shop-in-the-dashboard) in USD with two products. Give one product a stock limit.
2. Open your site’s code in your editor. Replace `shop_replace_me` in one prompt below with the public ID of your sandbox shop. Never paste an API key or a checkout link into the prompt.
3. Review the changes locally. Check that a sold-out product has no purchase link, an empty catalog has a message and a network error offers a retry. Follow **View cart** and confirm the destination is your test shop before testing an order.

For a full app with a cart on your site, start with the [Next.js ecommerce template](https://github.com/flint-pay/nextjs-ecommerce-starter). For Lovable, see the [mug shop and prompt](https://github.com/flint-pay/lovable-ecommerce-starter).

## Cursor

```text
Adapt my product grid for a Flint sandbox on a separate /shop
route. Reuse our grid and loading states. Leave existing Stripe
routes alone. No keys, account access, payments or deployment.

Write a browser loader for GET
https://api.withflintpay.com/v1/shops/shop_replace_me/public
with cache: "no-store". Reject non-OK, Flint-Mode header other
than "test", data.shop.status other than "active" or
data.shop.currency other than "USD". Offer retry on error.
Allow null currency only for an empty listings array and show no links then.
Return only the shop URL and display fields. Never log or persist
the response or resolution_context.

Map data.listings by shop_listing_id. Show name as text and
is_sold_out as a Sold out label without a link. Link available
products to data.shop.url + "/p/" + shop_listing_id and View cart
to data.shop.url + "/cart". Let Flint handle options, inventory,
shipping, gift cards and checkout. Test with mocked responses,
including sold out, empty, failed and live. Show the diff.
```

## Claude Code

```text
Read the project's instructions. Add a sandbox storefront using
the existing layout. Preserve all Stripe integrations. Use only
the public shop read, no keys or account tools. Don't deploy or pay.

Fetch https://api.withflintpay.com/v1/shops/shop_replace_me/public
client-side with cache: "no-store". Require response.ok, header
Flint-Mode equal to "test", data.shop.status equal to "active"
and data.shop.currency equal to "USD". Show retry on error and
an empty state without links for no listings. Only an empty listings array
can have null currency. Never log or save the response.

For each item in data.listings render its name as text. Show
Sold out without a link if item.is_sold_out. Otherwise use
data.shop.url + "/p/" + item.shop_listing_id as the href.
Add View cart at data.shop.url + "/cart". Leave product choices,
shipping, gift card codes and payment on Flint's hosted pages.

Use browser fixtures for a mug and gift card. Check keyboard
navigation, mobile layout, the two distinct product URLs and
a live-mode response with zero shop links. Report test results.
```

## Codex

```text
Implement a Flint sandbox shop page and regression tests in this
repo. Use its existing conventions. Keep current Stripe sales
untouched. No secrets, backend writes, deployments or payments.

In the browser GET https://api.withflintpay.com/v1/shops/shop_replace_me/public
with cache: "no-store". Accept only OK responses with Flint-Mode
header "test", data.shop.status "active" and data.shop.currency
"USD". Never cache or log the body. Show retry on failure.
Allow null currency only when data.listings is empty. In that case show
an empty state without links. Otherwise render data.listings. Use names as text.
Link each item to data.shop.url + "/p/" + item.shop_listing_id
unless is_sold_out, then show Sold out without a link. Include
View cart at data.shop.url + "/cart". Flint handles inventory,
shipping, gift card redemption and payment on the hosted pages.

Mock the API. Test a last mug becoming sold out after reload
while the gift card stays available. Test missing and live mode
headers, network errors and recovery. Run the relevant checks
and give me steps to verify the order myself in the Dashboard.
```

[Browse all ecommerce examples](README.md)
