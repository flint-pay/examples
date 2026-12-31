import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withRef } from './links.mjs';

export const catalog = JSON.parse(readFileSync(new URL('../catalog.json', import.meta.url)));
const sections = [
  ['Start a store', ['nextjs-ecommerce-starter', 'lovable-ecommerce-starter']],
  ['Add a cart to your site', ['framer-ecommerce', 'webflow-ecommerce']],
  ['Keep checkout on your domain', ['nextjs-headless-checkout', 'headless-storefront']],
  ['Manage orders after checkout', ['customer-account-portal', 'node-webhook-receiver']],
];

export function render(items) {
  const lines = [
    '# Ecommerce templates and checkout examples for Flint Pay',
    '',
    'Choose the project that fits your store. Each link opens a standalone repository with source code, setup steps and tests.',
    '',
    '[Try the coffee shop in test mode](https://flint.show/) · [Create a Flint sandbox](https://app.withflintpay.com/sign-up?ref=github-examples) · [Read the docs](https://developers.withflintpay.com/?ref=github-examples)',
    '',
    'If you already use Stripe, you can [connect an eligible account](https://developers.withflintpay.com/docs/guides/own-stripe-account?ref=github-examples) before your first live Flint payment. You keep your Stripe balance and payouts. [Flint fees](https://withflintpay.com/pricing?ref=github-examples) apply in addition to Stripe fees.',
  ];
  const remaining = new Map(items.map(item => [item.repo, item]));
  if (remaining.size !== items.length) throw new Error('Duplicate repository');
  for (const [heading, repos] of sections) {
    lines.push('', '## ' + heading, '', '| Preview | Example |', '| --- | --- |');
    for (const repo of repos) {
      const { title, task, guide } = remaining.get(repo);
      const href = 'https://github.com/flint-pay/' + repo;
      lines.push(`| [![${title}](previews/${repo}.png)](${href}) | **[${title}](${href})**<br>${task}<br>[View setup and code](${href}) · [Read the guide](${withRef('https://developers.withflintpay.com/docs/guides/' + guide)}) |`);
      remaining.delete(repo);
    }
  }
  if (remaining.size) throw new Error('Every repository needs a section');
  lines.push('', '## Add products with an AI coding tool', '',
    'Already have a website? [Copy a storefront prompt for Cursor, Claude Code or Codex](storefront-prompts.md) to list products and link to a hosted cart while your Stripe links stay in place.', '',
    '## Before you connect a shop', '',
    'Start with the sample data where available. Use a dedicated Flint sandbox for checkout tests. Some setup scripts change products or delivery settings. Keep test keys on the server and out of Git. Never include keys, checkout URLs or customer details in an issue.',
    '',
    'For a cart that runs without a database or API key, choose the [Next.js starter](https://github.com/flint-pay/nextjs-ecommerce-starter). The embedded checkout and account examples use SQLite and need persistent storage.',
    '',
    '## Contribute', '',
    'Open issues and changes in the repository for the example you use. To update this directory, edit [the catalog](catalog.json), add a preview made with sample data and run `node scripts/catalog.mjs` and `npm test` with Node.js 24 or later.',
    '',
    'Existing folder links and [cross-app tests](COMPATIBILITY.md) still work. This directory uses the [Apache 2.0 license](LICENSE). Each standalone project includes its own license.', '');
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('../README.md', import.meta.url), render(catalog));
}
