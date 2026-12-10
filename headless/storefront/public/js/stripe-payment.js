// @ts-check
// Stripe.js wrapper for the checkout page. It mounts the Payment Element and,
// when wallets are offered, a separate Express Checkout Element. It creates a
// single-use credential (ConfirmationToken or PaymentMethod) for the app server
// and runs a pending provider action. It never calls Flint.
//
// Stripe.js is loaded by the page with a script tag from js.stripe.com. This
// module does not bundle or self-host it.

/** @typedef {import('./money.js').Money} Money */
/**
 * @typedef {{
 *   publishable_key?: string,
 *   account_id?: string,
 *   return_url?: string,
 *   elements?: {
 *     mode: string, next_step: string, submit_to?: string, payment_method_creation?: string,
 *     payment_method_types: string[], digital_wallets?: string[], amount_money?: Money | null,
 *     payment_method_options?: Record<string, any>,
 *   } | null,
 * }} StripeGuidance
 */
/**
 * @typedef {{
 *   publishable_key: string, account_id?: string | null,
 *   payment_intent?: { client_secret: string, stripe_js_call: string } | null,
 *   setup_intent?: { client_secret: string, stripe_js_call: string } | null,
 * }} StripeAction
 */
/**
 * The pending action the app hands the page: a closed union on `type`. The page branches on `type`
 * and never guesses the variant from whether `stripe` is present.
 * @typedef {{ type: 'url', url: string, expiresAt: string } | { type: 'stripe', stripe: StripeAction, expiresAt: string }} ClientAction
 */
/** @typedef {{ kind: 'confirmation_token' | 'payment_method_token', value: string }} Credential */
/** @typedef {{ name: string, email: string, country?: string, postal_code?: string }} Billing */
/** @typedef {{ name: string, address: { line1?: string, line2?: string, city?: string, state?: string, postal_code?: string, country?: string } } | null} Shipping */

const STRIPE_WAIT_MS = 10_000;

/** @returns {Promise<any>} */
export function whenStripeLoaded() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      const factory = /** @type {any} */ (window).Stripe;
      if (factory) return resolve(factory);
      if (Date.now() - started > STRIPE_WAIT_MS) return reject(new Error('stripe_not_loaded'));
      window.setTimeout(check, 50);
    };
    check();
  });
}

/**
 * True when the action's own expiry has passed. A missing or unreadable expiry is not treated as
 * expired: the server decides, and the resume that follows reads the true outcome.
 * @param {{ expiresAt?: unknown } | null | undefined} action
 * @param {number} [now]
 */
export function isActionExpired(action, now = Date.now()) {
  if (!action || typeof action.expiresAt !== 'string') return false;
  const at = Date.parse(action.expiresAt);
  return Number.isFinite(at) && at <= now;
}

/**
 * Only an http or https address is followed, so a malformed or script address never navigates.
 * @param {unknown} value
 * @returns {string | null}
 */
function redirectTarget(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * Opens a pending action by its type, with no Elements, guidance or card form. Only the action Flint
 * returned is used.
 *
 * - `url`: a top-level redirect to the Flint-hosted page. The buyer returns through this app's return route.
 * - `stripe`: Stripe.js `handleNextAction`. Anything but `handle_next_action` is refused without calling Stripe.
 * - an unknown `type`, an unusable action, or one past its `expiresAt` is not opened.
 *
 * `invoked` is true once the redirect started or Stripe was called, whether or not Stripe returned an error.
 * `redirected` is true for a redirect: the page is leaving, so the caller must not resume or read.
 * `expired` is true when the action's expiry has passed.
 * The client secret is used once and never logged or written to the page.
 * @param {ClientAction | null | undefined} action
 * @param {{ onInvoke?: () => void, navigate?: (url: string) => void, now?: number }} [hooks]
 * @returns {Promise<{ invoked: boolean, redirected?: boolean, expired?: boolean, error?: { message?: string, code?: string } }>}
 */
export async function runClientAction(action, hooks) {
  if (!action || typeof action !== 'object') return { invoked: false, error: { message: 'missing_client_action' } };
  if (isActionExpired(action, hooks?.now)) return { invoked: false, expired: true, error: { message: 'client_action_expired' } };
  if (action.type === 'url') {
    const target = redirectTarget(action.url);
    if (!target) return { invoked: false, error: { message: 'missing_client_action' } };
    hooks?.onInvoke?.();
    (hooks?.navigate ?? ((/** @type {string} */ url) => window.location.assign(url)))(target);
    return { invoked: true, redirected: true };
  }
  if (action.type !== 'stripe') return { invoked: false, error: { message: 'unsupported_client_action' } };
  const stripe = action.stripe;
  const call = stripe?.payment_intent ?? stripe?.setup_intent;
  if (!stripe?.publishable_key || !call?.client_secret || call.stripe_js_call !== 'handle_next_action') return { invoked: false, error: { message: 'missing_client_action' } };
  let factory;
  try {
    factory = await whenStripeLoaded();
  } catch {
    return { invoked: false, error: { message: 'stripe_not_loaded' } };
  }
  const client = factory(stripe.publishable_key, stripe.account_id ? { stripeAccount: stripe.account_id } : undefined);
  hooks?.onInvoke?.();
  try {
    const result = await client.handleNextAction({ clientSecret: call.client_secret });
    return result?.error ? { invoked: true, error: result.error } : { invoked: true };
  } catch (error) {
    return { invoked: true, error: { message: String(/** @type {any} */ (error)?.message ?? error) } };
  }
}

/** @param {Money | null | undefined} money */
function minorNumber(money) {
  return money ? Number(money.amount) : 0;
}

/**
 * @param {Record<string, any> | undefined} options
 * @param {boolean} saving
 */
function optionsForSaving(options, saving) {
  /** @type {Record<string, any>} */
  const copy = JSON.parse(JSON.stringify(options ?? {}));
  if (saving) {
    for (const type of ['us_bank_account', 'affirm']) {
      if (copy[type]) copy[type] = { ...copy[type], setup_future_usage: 'none' };
    }
  }
  return copy;
}

/**
 * @param {{
 *   guidance: StripeGuidance,
 *   kind: 'order' | 'subscription',
 *   saveOffered: boolean,
 *   businessName: string,
 *   excludeAffirm: boolean,
 *   amount: Money | null,
 *   mounts: { payment: HTMLElement, wallets: HTMLElement | null, walletsRegion: HTMLElement | null, messaging: HTMLElement | null },
 *   onChange: (change: { complete: boolean, type: string }) => void,
 *   onReady: () => void,
 *   onWalletClick: () => boolean,
 *   onWalletConfirm: (event: any, makeCredential: () => Promise<{ credential?: Credential, error?: { message: string } }>) => Promise<void>,
 *   getBilling: () => Billing,
 *   getShipping: () => Shipping,
 * }} options
 */
export async function createStripePayment(options) {
  const factory = await whenStripeLoaded();
  const stripeInfo = options.guidance;
  const guidance = stripeInfo.elements;
  // The return address rotates when the order is refreshed, so it is read when a credential is made.
  let returnUrl = stripeInfo.return_url;
  if (!stripeInfo.publishable_key || !guidance) throw new Error('payment_guidance_missing');
  /** @type {any} */
  let stripe = factory(stripeInfo.publishable_key, stripeInfo.account_id ? { stripeAccount: stripeInfo.account_id } : undefined);
  const currency = (options.amount?.currency ?? guidance.amount_money?.currency ?? 'usd').toLowerCase();
  const setupMode = guidance.mode === 'setup';
  const subscription = options.kind === 'subscription';
  let saving = false;
  let amountMinor = minorNumber(options.amount ?? guidance.amount_money);
  const types = guidance.payment_method_types.filter((type) => !(options.excludeAffirm && type === 'affirm'));

  // The Payment and Express Checkout Elements share one explicit method selection. Stripe rejects wallet
  // tokens from Elements that use automatic methods when the backend lists its allowed methods.
  const baseOptions = () => {
    /** @type {Record<string, any>} */
    const base = {
      mode: guidance.mode,
      currency,
      paymentMethodCreation: 'manual',
      appearance: { theme: 'stripe', variables: { colorPrimary: '#1f5a3d', colorText: '#1d1b16', fontFamily: 'system-ui, sans-serif', borderRadius: '4px' } },
    };
    if (!setupMode) base.amount = amountMinor;
    if (subscription) base.setupFutureUsage = 'off_session';
    base.paymentMethodTypes = types;
    if (guidance.payment_method_options) base.paymentMethodOptions = optionsForSaving(guidance.payment_method_options, false);
    return base;
  };

  const paymentElements = stripe.elements(baseOptions());
  // The business name Stripe shows in mandate and terms text. Without it Stripe uses the Stripe account's name.
  const paymentElement = paymentElements.create('payment', {
    business: { name: options.businessName },
    wallets: { applePay: 'never', googlePay: 'never' },
    ...(options.saveOffered ? { terms: { card: 'never' } } : {}),
    fields: { billingDetails: { name: 'never', email: 'never' } },
    defaultValues: { billingDetails: { name: options.getBilling().name, email: options.getBilling().email } },
  });
  let complete = false;
  let selectedType = 'card';
  paymentElement.on('change', (/** @type {any} */ event) => {
    complete = Boolean(event.complete);
    selectedType = event.value?.type ?? selectedType;
    options.onChange({ complete, type: selectedType });
  });
  paymentElement.on('ready', () => options.onReady());
  paymentElement.mount(options.mounts.payment);

  /** @type {any} */
  let walletElements = null;
  /** @type {any} */
  let walletElement = null;
  const wallets = (guidance.digital_wallets ?? []).filter(Boolean);
  if (wallets.length && options.mounts.wallets && options.mounts.walletsRegion) {
    try {
      walletElements = stripe.elements(baseOptions());
      walletElement = walletElements.create('expressCheckout', {
        paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never', amazonPay: 'never', paypal: 'never' },
        buttonHeight: 44,
      });
      walletElement.on('ready', (/** @type {any} */ event) => {
        const available = event?.availablePaymentMethods;
        if (available && (available.applePay || available.googlePay)) options.mounts.walletsRegion?.removeAttribute('hidden');
      });
      walletElement.on('click', (/** @type {any} */ event) => {
        if (options.onWalletClick()) event.resolve({});
      });
      walletElement.on('confirm', (/** @type {any} */ event) =>
        options.onWalletConfirm(event, async () => {
          const submit = await walletElements.submit();
          if (submit?.error) return { error: submit.error };
          return makeToken(walletElements, 'wallet');
        }),
      );
      walletElement.mount(options.mounts.wallets);
    } catch {
      // Wallets are optional. The card form stays usable.
      walletElement = null;
    }
  }

  /** @type {any} */
  let messaging = null;
  if (options.mounts.messaging && types.includes('affirm') && !setupMode && currency === 'usd') {
    try {
      messaging = stripe.elements().create('paymentMethodMessaging', { amount: amountMinor, currency: 'USD', paymentMethodTypes: ['affirm'], countryCode: 'US' });
      messaging.mount(options.mounts.messaging);
    } catch {
      messaging = null;
    }
  }

  /**
   * @param {any} elements
   * @param {'card' | 'wallet'} source
   * @returns {Promise<{ credential?: Credential, error?: { message: string, code?: string } }>}
   */
  async function makeToken(elements, source) {
    const billing = options.getBilling();
    /** @type {Record<string, any>} */
    const billingDetails = { name: billing.name, email: billing.email };
    // Affirm needs the billing country and postal code. The Payment Element keeps its own address fields, so only Affirm sends them.
    if (source === 'card' && selectedType === 'affirm' && (billing.country || billing.postal_code)) {
      billingDetails.address = {};
      if (billing.country) billingDetails.address.country = billing.country;
      if (billing.postal_code) billingDetails.address.postal_code = billing.postal_code;
    }
    if (guidance?.next_step === 'create_confirmation_token') {
      /** @type {Record<string, any>} */
      const params = { payment_method_data: { billing_details: billingDetails } };
      if (returnUrl) params.return_url = returnUrl;
      const shipping = options.getShipping();
      if (shipping) params.shipping = shipping;
      const result = await stripe.createConfirmationToken({ elements, params });
      if (result.error) return { error: result.error };
      return { credential: { kind: 'confirmation_token', value: result.confirmationToken.id } };
    }
    const result = await stripe.createPaymentMethod({ elements, params: { billing_details: billingDetails } });
    if (result.error) return { error: result.error };
    void source;
    return { credential: { kind: 'payment_method_token', value: result.paymentMethod.id } };
  }

  return {
    /** Collects and tokenizes the typed payment details. */
    async createCredential() {
      const submit = await paymentElements.submit();
      if (submit?.error) return { error: submit.error };
      return makeToken(paymentElements, 'card');
    },

    /** @param {string | undefined} value */
    setReturnUrl(value) {
      returnUrl = value;
    },

    isComplete: () => complete,
    selectedType: () => selectedType,

    /** @param {boolean} value */
    async setSaving(value) {
      saving = value;
      /** @type {Record<string, any>} */
      const update = { setupFutureUsage: value ? 'on_session' : null };
      if (guidance.payment_method_options) update.paymentMethodOptions = optionsForSaving(guidance.payment_method_options, value);
      const finished = new Promise((resolve) => {
        paymentElements.on?.('update-end', resolve);
        window.setTimeout(resolve, 3000);
      });
      try {
        await paymentElements.update(update);
        await finished;
      } catch {
        // The next token request reports the real problem if the update failed.
      }
    },

    isSaving: () => saving,

    /** @param {Money | null} money */
    updateAmount(money) {
      if (setupMode || !money || Number(money.amount) <= 0) return;
      amountMinor = minorNumber(money);
      paymentElements.update({ amount: amountMinor });
      walletElements?.update({ amount: amountMinor });
      messaging?.update({ amount: amountMinor });
    },

    clearPayment() {
      try {
        paymentElement.clear();
      } catch {
        // clear() is not available on every Stripe.js build.
      }
      complete = false;
      options.onChange({ complete: false, type: selectedType });
    },

    /**
     * Runs the pending provider action. A new Stripe instance is used when the
     * action names a different publishable key or connected account.
     * @param {ClientAction} action
     * @returns {Promise<{ error?: { message?: string, code?: string } }>}
     */
    async handleNextAction(action) {
      const run = await runClientAction(action);
      return run.error ? { error: run.error } : {};
    },

    destroy() {
      for (const element of [paymentElement, walletElement, messaging]) {
        try {
          element?.destroy();
        } catch {
          // Already gone.
        }
      }
      stripe = null;
    },
  };
}
