// STAGING ACCEPTANCE: loyalty journeys SF-30 and SF-31.
//
// They need a sandbox with an active loyalty program, such as the Bean Club that `npm run setup -- --apply` creates:
// 1 bean per $1, 250 beans for joining on the first paid order, and "$5 off your order" for 250 beans. SF-31 also
// needs STOREFRONT_LOYALTY_EMAIL and STOREFRONT_CODE_COMMAND (see support/staging.ts), because a guest confirms their
// email with a code before Flint lets the checkout spend their points.

import { expect, test, type Page } from '@playwright/test';
import {
  addToCart, CARDS, emailedCode, ensureTestMode, enterCard, fillBillingAddressIfRequired, fillContact, inboxEmail, payNow,
  requireAcceptance, startCheckout, watchConsole, watchFlintHosts,
} from './support/staging.ts';

requireAcceptance();

test.beforeEach(async ({ page }) => ensureTestMode(page));

/** The online class needs no delivery, so each order is the class price: $35.00 earns 35 beans. */
const CLASS = 'brewing-class';

async function requireProgram(page: Page) {
  await page.goto('/');
  test.skip(!(await page.getByTestId('sf-beans-line').isVisible()), 'the sandbox runs no loyalty program; run npm run setup -- --apply');
}

async function paidOrderEarns(page: Page, points: number) {
  await expect(page.getByTestId('sf-complete-status')).toHaveAttribute('data-status', 'paid', { timeout: 60_000 });
  // Flint posts points seconds after payment. Until then the page shows the estimate, worded as one.
  const earned = page.getByTestId('sf-loyalty-earned');
  await expect(earned).toBeVisible();
  await expect(earned).toHaveAttribute('data-state', 'earned', { timeout: 60_000 });
  await expect(earned).toHaveAttribute('data-points', String(points));
  await expect(earned).toContainText(`You earned ${points} beans with this order.`);
  await expect(page.getByTestId('sf-complete-payment-method')).toContainText('Visa card');
}

/** A guest asks for the code, reads it from the inbox, and confirms it. */
async function confirmEmail(page: Page, email: string) {
  await fillContact(page, email);
  await fillBillingAddressIfRequired(page);
  await expect(page.getByTestId('sf-loyalty-rewards')).toHaveCount(0);
  const since = new Date(Date.now() - 5_000).toISOString();
  await page.getByTestId('sf-loyalty-confirm').click();
  await expect(page.getByTestId('sf-loyalty-code-form')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('sf-loyalty-code').fill(await emailedCode(email, since));
  await page.getByTestId('sf-loyalty-code-confirm').click();
  await expect(page.getByTestId('sf-loyalty')).toHaveAttribute('data-buyer', 'confirmed', { timeout: 30_000 });
}

async function useFiveOff(page: Page) {
  const five = page.getByTestId('sf-loyalty-reward-250');
  await expect(five).toHaveAttribute('data-can-apply', 'true');
  const [applied] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/loyalty/apply')),
    five.getByTestId('sf-loyalty-use').click(),
  ]);
  expect(applied.status()).toBe(200);
  await expect(page.getByTestId('sf-loyalty-applied')).toContainText('$5 off your order applied. It uses 250 beans.');
  await expect(page.getByTestId('sf-summary-discounts')).toHaveAttribute('data-amount-minor', '500');
}

test('SF-30 a guest sees what the order earns and a prompt to confirm their email, not the rewards', async ({ page }) => {
  const flint = watchFlintHosts(page);
  const console = watchConsole(page);
  await requireProgram(page);
  await expect(page.getByTestId('sf-beans-line')).toContainText('Earn 1 bean for every $1');
  await addToCart(page, 'stoneware-mug');
  await startCheckout(page);
  await fillContact(page);
  await expect(page.locator('#contact-email-hint')).toContainText('This is a demo store, so emails may not arrive.');
  const loyalty = page.getByTestId('sf-loyalty');
  await expect(loyalty).toHaveAttribute('data-buyer', 'guest');
  await expect(page.getByTestId('sf-loyalty-guest')).toContainText('Have beans? Sign in or confirm your email to use them.');
  await expect(page.getByTestId('sf-loyalty-rewards')).toHaveCount(0);
  await expect(page.getByTestId('sf-loyalty-balance')).toHaveCount(0);
  // The mug is $24.00. The estimate leaves out any bonus for joining.
  await expect(page.getByTestId('sf-loyalty-estimate').first()).toHaveAttribute('data-points', '24');
  flint.assertClean();
  expect(console).toEqual([]);
});

test('SF-31 a new buyer earns beans, confirms their email, applies $5 off, loses it to a cart edit, confirms again, and pays with it', async ({ page }) => {
  const email = inboxEmail();
  test.skip(!email, 'set STOREFRONT_LOYALTY_EMAIL and STOREFRONT_CODE_COMMAND to read the emailed code');
  test.setTimeout(420_000);
  const flint = watchFlintHosts(page);
  await requireProgram(page);

  // First order: a new customer joins on payment and earns 35 beans, plus the 250-bean bonus for joining.
  await addToCart(page, CLASS);
  await startCheckout(page);
  await fillContact(page, email);
  await fillBillingAddressIfRequired(page);
  await expect(page.getByTestId('sf-loyalty-estimate').first()).toHaveAttribute('data-points', '35');
  await enterCard(page, CARDS.success);
  await payNow(page);
  await paidOrderEarns(page, 35);
  await expect(page.getByTestId('sf-receipt-note')).toBeVisible();

  // Second order: the guest confirms their email with a code, which lets this checkout spend their 285 beans.
  await addToCart(page, CLASS);
  await startCheckout(page);
  await confirmEmail(page, email!);
  await expect(page.getByTestId('sf-loyalty-balance')).toHaveText('You have 285 beans.');
  await useFiveOff(page);
  // A cart edit replaces the checkout session, and only the confirmed credential could pay with the reward, so it
  // comes off and the page says so.
  await addToCart(page, CLASS);
  await startCheckout(page);
  await expect(page.getByTestId('sf-notice-reward_released')).toBeVisible();
  await expect(page.getByTestId('sf-loyalty-applied')).toHaveCount(0);
  await expect(page.getByTestId('sf-summary-discounts')).toHaveCount(0);
  // Confirming again on the new session brings the reward back. Two classes, $70.00, less $5 earns 65 beans.
  await confirmEmail(page, email!);
  await expect(page.getByTestId('sf-loyalty-balance')).toHaveText('You have 285 beans.');
  await expect(page.getByTestId('sf-loyalty-reward-450')).toContainText('165 more beans needed');
  await useFiveOff(page);
  await expect(page.getByTestId('sf-loyalty-estimate').first()).toHaveAttribute('data-points', '65');
  await fillBillingAddressIfRequired(page);
  await enterCard(page, CARDS.success);
  await payNow(page);
  await paidOrderEarns(page, 65);
  flint.assertClean();
});
