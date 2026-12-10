// @ts-check
// Checkout page controller. The server renders every section from the current
// state. This module saves edits through the app's JSON jobs, swaps the server
// rendered regions after each job, and drives the payment state machine.
// It talks only to this app. Stripe.js is the only third-party script.

import * as logic from './checkout-logic.js';
import { $, $$, announce, csrfToken, focusElement, setBusy } from './dom.js';
import { mountChallengeFrame } from './gift-challenge.js';
import { formatMoney, sameMoney } from './money.js';
import { createStripePayment, isActionExpired, runClientAction } from './stripe-payment.js';

/** @typedef {import('../../src/views/types.ts').CheckoutState} CheckoutState */
/** @typedef {import('../../src/views/types.ts').GiftChallengeView} GiftChallengeView */
/** @typedef {import('../../src/views/types.ts').GiftChallengeBoot} GiftChallengeBoot */
/** @typedef {import('./money.js').Money} Money */
/** @typedef {{ kind?: string, code?: string, message_key?: string, request_id?: string }} JobError */
/** @typedef {{ ok: boolean, status: number, transport?: boolean, error?: JobError, state?: CheckoutState, gift_challenge?: GiftChallengeView, next?: string, client_action?: any, pending_action_id?: string }} JobResult */

const bootNode = document.getElementById('checkout-bootstrap');
if (!bootNode) throw new Error('checkout bootstrap missing');
const boot = /** @type {{ ref: string, store: string, state: CheckoutState, gift_challenge?: GiftChallengeBoot, messages: Record<string, string>, labels: Record<string, string> }} */ (
  JSON.parse(bootNode.textContent ?? '{}')
);

const REF = boot.ref;
const POLL_START_MS = 500;
const POLL_MAX_MS = 5000;
const POLL_LIMIT_MS = 60_000;
/** Resume requests one recovery run may send. Each replays the same saved request. */
const MAX_RESUME_POSTS = 3;
/** How many times a cancel is tried for an action that can no longer open, before the buyer decides. */
const CANCEL_TRIES = 3;
const BILLING_FOCUS_KEY = 'sf-focus-billing-title';
const SWAP_REGIONS = ['notices', 'summary', 'discount', 'delivery', 'billing', 'gift-cards', 'tip', 'contact-extra'];

const app = {
  state: boot.state,
  /** The amount the buyer last saw next to the Pay button. */
  approved: /** @type {Money | null} */ (logic.outstandingOf(boot.state)),
  paymentState: /** @type {string} */ ('loading'),
  busy: false,
  flow: /** @type {Awaited<ReturnType<typeof createStripePayment>> | null} */ (null),
  /** What the mounted form was built for. A matching key keeps the form; see `mountPayment`. */
  flowKey: '',
  /** The part of the guidance Elements cannot change after creation. A refresh that differs rebuilds the form. */
  flowElements: '',
  /** The mount in progress. Mounts run one at a time. */
  mounting: /** @type {Promise<void> | null} */ (null),
  /** True while a wallet confirmation is turning the form into a credential. */
  collecting: false,
  excludeAffirm: logic.affirmShouldBeRemoved(logic.declineCode(boot.state)),
  elementsComplete: false,
  selectedType: 'card',
  /** Pending provider action ids this page already ran, with how many times. */
  handledActions: /** @type {Map<string, number>} */ (new Map()),
  pendingActionId: '',
  /** True once a url action started leaving this page. */
  redirecting: false,
  generation: 0,
  verifiedEmail: '',
  quoteRetries: 0,
  autoRequoted: '',
  /** True while a payment is being finished and the order must not change. */
  locked: false,
  /** Pay requests this page has sent. A job queued before the next one still runs under the submitting lock. */
  paysSent: 0,
  /** Message to show once an automatic re-quote finishes. */
  afterQuote: '',
};
/** Every mutation goes through this queue. Payment reads and resumes do not. */
const uiJobs = logic.createUiJobQueue();
const contactEdits = logic.createContactEdits();
/** Submitted job forms still waiting in or running through `uiJobs`, counted by kind. */
const queuedForms = /** @type {Map<string, number>} */ (new Map());

/**
 * The gift card verification. States (data-challenge-state on the gift card section): none, loading,
 * slow, checking, failed, expired, and the terminal unavailable, origin_required, and unconfirmed.
 * The frame address lives only in `view`, which comes from the answer to one Apply.
 */
const gift = {
  state: /** @type {string} */ ('none'),
  mounts: 0,
  view: /** @type {GiftChallengeView | null} */ (null),
  /** A fresh challenge Flint sent back after it rejected a proof. Try again uses it without a request. */
  held: /** @type {GiftChallengeView | null} */ (null),
  /** The code the open check is for, as Apply sent it. A region swap before the check began may have emptied the field. */
  code: '',
  frame: /** @type {{ unmount(): void } | null} */ (null),
  /** Changes whenever a frame is mounted or the check ends, so a late answer for an old one is dropped. */
  generation: 0,
  /** True when a region swap was skipped while the check was open. */
  skipped: false,
};
const GIFT_ACTIVE = new Set(['loading', 'slow', 'checking', 'failed', 'expired']);

// ----- Copy -----

/**
 * @param {string} key
 * @param {Record<string, string | number | undefined>} [params]
 */
function msg(key, params = {}) {
  const template = boot.messages[key] ?? boot.messages.generic_error ?? 'Something went wrong. Try again.';
  return template.replace(/\{(\w+)\}/g, (whole, name) => (params[name] === undefined ? whole : String(params[name])));
}

const KIND_FALLBACK = /** @type {Record<string, string>} */ ({
  rate_limited: 'rate_limited',
  auth: 'session_ended',
  unavailable: 'unavailable',
  unknown_outcome: 'unknown_outcome',
  not_found: 'not_found',
});

/** @param {JobError | undefined} error */
function errorKey(error) {
  if (!error) return 'generic_error';
  for (const candidate of [error.message_key, error.code?.toLowerCase()]) {
    if (candidate && Object.hasOwn(boot.messages, candidate)) return candidate;
  }
  if (error.code?.toLowerCase().startsWith('save_payment_method_')) return 'save_payment_method_failed';
  return (error.kind && KIND_FALLBACK[error.kind]) || 'generic_error';
}

/**
 * @param {JobError | undefined} error
 * @param {string} [fallbackKey]
 */
function errorText(error, fallbackKey) {
  let key = errorKey(error);
  if (key === 'generic_error' && fallbackKey && error?.kind !== 'bug' && error?.kind !== 'unavailable' && error?.kind !== 'rate_limited' && error?.kind !== 'auth') key = fallbackKey;
  const text = msg(key, { store: boot.store });
  return key === 'generic_error' && error?.request_id ? `${text} ${msg('reference_id', { id: error.request_id })}` : text;
}

// ----- Requests -----

/**
 * @param {'GET' | 'POST'} method
 * @param {string} suffix
 * @param {unknown} [body]
 * @returns {Promise<JobResult>}
 */
async function request(method, suffix, body) {
  try {
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/json', 'X-CSRF-Token': csrfToken() };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    const response = await fetch(`/checkout/${encodeURIComponent(REF)}${suffix}`, {
      method,
      headers,
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      credentials: 'same-origin',
    });
    const json = /** @type {any} */ (await response.json().catch(() => null));
    if (!json) {
      const kind = response.status === 429 ? 'rate_limited' : response.status === 401 ? 'auth' : response.status >= 500 ? 'unknown_outcome' : 'bug';
      return { ok: false, status: response.status, error: { kind, code: `HTTP_${response.status}` } };
    }
    if (typeof json.pending_action_id === 'string') app.pendingActionId = json.pending_action_id;
    if (json.error) return { ok: false, status: response.status, error: json.error, state: json.state, next: json.next, client_action: json.client_action };
    return { ok: response.ok, status: response.status, ...json };
  } catch {
    return { ok: false, status: 0, transport: true, error: { kind: 'unknown_outcome', code: 'NETWORK_ERROR', message_key: 'network_error' } };
  }
}

// ----- Elements of the page -----

const root = /** @type {HTMLElement} */ ($('[data-checkout]'));
const paymentSection = () => $('#payment');
const payForm = () => /** @type {HTMLFormElement | null} */ ($('#pay-form'));
const payButton = () => /** @type {HTMLButtonElement | null} */ ($('#pay-button'));
const blockerNode = () => $('#pay-blocker');
const messageNode = () => $('#payment-message');

/** @param {string} id */
function value(id) {
  const input = document.getElementById(id);
  return input instanceof HTMLInputElement ? input.value.trim() : '';
}

function affirmCountrySelect() {
  const select = document.getElementById('affirm-country');
  return select instanceof HTMLSelectElement ? select : null;
}

function affirmPostalInput() {
  const input = document.getElementById('affirm-postal');
  return input instanceof HTMLInputElement ? input : null;
}

/** The buyer is paying with Affirm in the Payment Element, so a billing country and postal code are needed. */
function affirmActive() {
  return needsProcessor() && !savedChoice() && app.selectedType === 'affirm';
}

/**
 * The billing country Affirm gets: the saved billing address first, then the buyer's choice. The tax location and the
 * delivery address are never used.
 */
function affirmCountry() {
  const saved = logic.buyerBillingCountry(app.state);
  if (saved) return saved;
  return affirmCountrySelect()?.value === 'US' ? 'US' : '';
}

const US_POSTAL_CODE = /^\d{5}(-\d{4})?$/;

/**
 * The billing postal code Affirm gets: the saved billing address first, then the buyer's valid entry. The delivery
 * address, the pickup search and the tax location are never used.
 */
function affirmPostalCode() {
  const saved = logic.buyerBillingPostalCode(app.state);
  if (saved) return saved;
  const typed = affirmPostalInput()?.value.trim() ?? '';
  return US_POSTAL_CODE.test(typed) ? typed : '';
}

/** The postal field is asked for only when Affirm is active, no postal code is saved, and the country can be US. */
function affirmPostalShown() {
  const saved = logic.buyerBillingCountry(app.state);
  return affirmActive() && !logic.buyerBillingPostalCode(app.state) && (!saved || saved === 'US') && affirmCountrySelect()?.value !== 'other';
}

function contact() {
  return { name: value('contact-name'), email: value('contact-email'), phone: value('contact-phone') };
}

// ----- Payment state machine -----

const OPEN_STATES = new Set(['authenticating', 'resuming', 'waiting', 'bank_processing', 'affirm_incomplete', 'submitting']);

/**
 * @param {string} next
 * @param {{ message?: string, focus?: boolean }} [options]
 */
function setPaymentState(next, options = {}) {
  app.paymentState = next;
  const section = paymentSection();
  if (section) section.setAttribute('data-state', next);
  for (const panel of $$('[data-panel]')) panel.toggleAttribute('hidden', panel.getAttribute('data-panel') !== panelFor(next));
  const waitText = $('[data-waiting-text]');
  if (waitText) waitText.textContent = next === 'resuming' ? boot.labels.stateResuming : app.redirecting && next === 'authenticating' ? boot.labels.stateRedirecting : boot.labels.stateWaiting;
  const form = payForm();
  if (form) form.toggleAttribute('data-locked', OPEN_STATES.has(next));
  lockSections(OPEN_STATES.has(next));
  if (options.message !== undefined) showMessage(options.message, options.focus !== false);
  else if (!['declined', 'pay_remaining', 'total_changed', 'ready'].includes(next)) hideMessage();
  refreshPayControls();
}

/**
 * While a payment is being finished, the order must not change under it. The
 * app rejects cart, delivery, discount, gift card, tip, and contact changes in
 * that window, so the controls are disabled and a note says why.
 * @param {boolean} locked
 */
function lockSections(locked) {
  // A check that is still open ends silently so its controls can be locked with the rest.
  if (locked && GIFT_ACTIVE.has(gift.state)) leaveGift('none');
  app.locked = locked;
  root.toggleAttribute('data-resolving', locked);
  $('[data-locked-note]')?.toggleAttribute('hidden', !locked);
  for (const control of $$('.checkout-section:not(.payment-section) :is(input, button, select, textarea)')) {
    if (!(control instanceof HTMLInputElement || control instanceof HTMLButtonElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement)) continue;
    if (locked && !control.disabled) {
      control.disabled = true;
      control.setAttribute('data-locked-by-payment', '');
    } else if (!locked && control.hasAttribute('data-locked-by-payment')) {
      control.disabled = false;
      control.removeAttribute('data-locked-by-payment');
    }
  }
}

/** @param {string} paymentState */
function panelFor(paymentState) {
  if (paymentState === 'affirm_incomplete') return 'affirm';
  if (paymentState === 'waiting' || paymentState === 'resuming' || paymentState === 'authenticating') return 'waiting';
  if (paymentState === 'bank_processing') return 'bank';
  return '';
}

/**
 * @param {string} text
 * @param {boolean} focus
 */
function showMessage(text, focus = true) {
  const node = messageNode();
  if (!node) return;
  node.textContent = text;
  node.hidden = !text;
  if (text && focus) focusElement(node);
}

function hideMessage() {
  const node = messageNode();
  if (!node) return;
  node.textContent = '';
  node.hidden = true;
  node.removeAttribute('data-code');
}

function needsProcessor() {
  return logic.needsProcessor(app.state);
}

function savedChoice() {
  const checked = $('[data-saved-methods] input[name="payment-source"]:checked');
  return checked instanceof HTMLInputElement && checked.value !== 'new' ? checked.value : null;
}

/** @returns {string[]} */
function currentBlockers() {
  /** @type {string[]} */
  const blockers = [];
  if (!logic.looksLikeEmail(value('contact-email'))) blockers.push('contact_email_missing');
  for (const code of logic.serverBlockers(app.state)) {
    if (code === 'attempt_open' && !OPEN_STATES.has(app.paymentState) && app.paymentState !== 'recovery') continue;
    blockers.push(code);
  }
  if (OPEN_STATES.has(app.paymentState) && !blockers.includes('attempt_open')) blockers.push('attempt_open');
  if (needsProcessor() && !savedChoice() && !app.elementsComplete && !blockers.includes('delivery_selection_missing')) blockers.push('elements_incomplete');
  if (affirmActive()) {
    const saved = logic.buyerBillingCountry(app.state);
    if (saved && saved !== 'US') blockers.push('billing_country_unsupported');
    else if (!affirmCountry()) blockers.push(affirmCountrySelect()?.value === 'other' ? 'billing_country_unsupported' : 'billing_country_missing');
    else if (!affirmPostalCode()) blockers.push(affirmPostalInput()?.value.trim() ? 'billing_postal_code_required' : 'billing_postal_code_missing');
  }
  const priority = ['session_not_open', 'attempt_open', 'contact_email_missing', 'billing_address_missing', 'billing_country_missing', 'billing_country_unsupported', 'billing_postal_code_missing', 'billing_postal_code_required', 'delivery_selection_missing', 'delivery_input_required', 'elements_incomplete'];
  return [...new Set(blockers)].sort((a, b) => priority.indexOf(a) - priority.indexOf(b));
}

function buttonLabel() {
  const outstanding = formatMoney(logic.processorMoney(app.state));
  switch (logic.buttonKind(app.state)) {
    case 'subscription_trial':
      return boot.labels.payTrial;
    case 'subscription_paid':
      return boot.labels.paySubscription.replace('{amount}', outstanding);
    case 'confirm_order':
      return boot.labels.payConfirmOrder;
    default:
      return boot.labels.payOrder.replace('{amount}', outstanding);
  }
}

function refreshPayControls() {
  const button = payButton();
  if (!button) return;
  button.textContent = buttonLabel();
  const blockers = app.paymentState === 'loading' ? ['elements_incomplete'] : currentBlockers();
  const busy = app.paymentState === 'submitting';
  button.disabled = blockers.length > 0 || busy;
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
  const note = blockerNode();
  if (note) {
    const first = blockers[0] ?? '';
    note.setAttribute('data-blocker', first);
    note.textContent = busy || app.paymentState === 'loading' ? '' : first ? msg(first) : '';
  }
  const fields = $('[data-payment-fields]');
  if (fields) fields.toggleAttribute('hidden', !needsProcessor() || savedChoice() !== null);
  const countryField = $('[data-affirm-country]');
  if (countryField) countryField.toggleAttribute('hidden', !(affirmActive() && !logic.buyerBillingCountry(app.state)));
  const country = affirmCountrySelect();
  // Disabled while the field is not asked for, so it never takes part in form validation or submission.
  if (country) country.disabled = !affirmActive() || OPEN_STATES.has(app.paymentState);
  const postalShown = affirmPostalShown();
  $('[data-affirm-postal]')?.toggleAttribute('hidden', !postalShown);
  const postal = affirmPostalInput();
  if (postal) postal.disabled = !postalShown || OPEN_STATES.has(app.paymentState);
  const settlement = logic.isSettlementOnly(app.state);
  const settlementNote = $('[data-settlement-note]');
  if (settlementNote) {
    const giftMoney = (app.state.order.gift_cards?.length ?? 0) > 0 ? app.state.order.gift_card_estimate?.gift_card_money : null;
    settlementNote.textContent = giftMoney ? boot.labels.settlementGiftCard.replace('{gift_card_money}', formatMoney(giftMoney)) : boot.labels.settlementDiscount;
    settlementNote.toggleAttribute('hidden', !settlement);
  }
  const split = $('[data-gift-split]');
  if (split) {
    const estimate = app.state.order.gift_card_estimate;
    const show = logic.collectionKindOf(app.state) === 'processor' && (app.state.order.gift_cards?.length ?? 0) > 0 && Boolean(estimate?.can_pay);
    split.textContent = show && estimate ? boot.labels.giftCardSplit.replace('{gift_card_money}', formatMoney(estimate.gift_card_money)).replace('{processor_money}', formatMoney(estimate.processor_money)) : '';
    split.toggleAttribute('hidden', !show);
  }
  $('[data-region="saved-methods"]')?.toggleAttribute('hidden', !needsProcessor());
  paymentSection()?.setAttribute('data-collection', logic.collectionKindOf(app.state));
  const saveBlock = $('[data-save-block]');
  const card = $('#save-card');
  if (saveBlock && card instanceof HTMLInputElement) {
    const allowed = app.selectedType === 'card' && !savedChoice();
    card.disabled = !allowed;
    if (!allowed && card.checked) {
      card.checked = false;
      void app.flow?.setSaving(false);
    }
    saveBlock.toggleAttribute('hidden', savedChoice() !== null);
    $('[data-save-phone]')?.toggleAttribute('hidden', !card.checked);
  }
}

// ----- Applying server state -----

/** @param {CheckoutState} state */
function applyState(state) {
  const previous = app.state;
  app.state = state;
  const outstanding = logic.outstandingOf(state);
  const processor = logic.processorMoney(state);
  // Elements fix their payment method types when created. When the current guidance differs, for example after a
  // gift card leaves only a card remainder, the form is rebuilt below instead of updated. A payment being collected
  // keeps its form, and `totalChanged` rebuilds it afterwards.
  const rebuild = Boolean(app.flow) && needsProcessor() && elementsKeyOf(state) !== app.flowElements && !flowInUse();
  if (rebuild) dropFlow();
  else if (!sameMoney(processor, logic.processorMoney(previous))) app.flow?.updateAmount(processor);
  app.approved = outstanding;
  const section = paymentSection();
  if (section) section.setAttribute('data-kind', state.kind);
  // When nothing is left for a processor, drop the card form so no entered card is carried over.
  if (!needsProcessor() && app.flow) {
    dropFlow();
    const card = $('#save-card');
    if (card instanceof HTMLInputElement) card.checked = false;
  }
  refreshPayControls();
  // Removing a gift card can bring the card form back after a settlement-only load.
  if (needsProcessor() && !app.flow && payForm() && app.paymentState !== 'loading' && !OPEN_STATES.has(app.paymentState)) void mountPayment({ quiet: rebuild });
}

/** The card form is being used to make a credential, so it must not be replaced. */
function flowInUse() {
  return app.busy || app.collecting || OPEN_STATES.has(app.paymentState);
}

/** Removes the mounted form and anything the buyer entered into it. */
function dropFlow() {
  app.flow?.destroy();
  app.flow = null;
  app.flowKey = '';
  app.flowElements = '';
  app.elementsComplete = false;
  app.selectedType = 'card';
  $('#payment-element')?.replaceChildren();
  $('#express-checkout')?.replaceChildren();
  $('#affirm-messaging')?.replaceChildren();
}

/**
 * The guidance Elements are built from. The return address is left out because it is read when a credential is made.
 * @param {CheckoutState} state
 */
function elementsKeyOf(state) {
  const source = logic.guidanceOf(state)?.stripe;
  const elements = source?.elements;
  if (!source || !elements) return '';
  return JSON.stringify([source.publishable_key, source.account_id, elements.mode, elements.next_step, elements.payment_method_types, elements.payment_method_options, elements.digital_wallets]);
}

/**
 * Replaces the server-rendered regions with the latest page. The payment form
 * and the contact inputs stay in place so typing and Stripe Elements survive.
 * @param {{ focusRegion?: string, announcePrefix?: string }} [options]
 */
async function refreshRegions(options = {}) {
  let response;
  try {
    response = await fetch(`/checkout/${encodeURIComponent(REF)}`, { headers: { Accept: 'text/html' }, credentials: 'same-origin' });
  } catch {
    return false;
  }
  if (response.redirected && /\/complete\/?$/.test(new URL(response.url).pathname)) {
    window.location.assign(response.url);
    return true;
  }
  if (!response.ok) return false;
  const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
  const bootNext = doc.getElementById('checkout-bootstrap');
  if (!bootNext) return false;
  /** @type {{ state: CheckoutState }} */
  const next = JSON.parse(bootNext.textContent ?? '{}');
  for (const name of SWAP_REGIONS) {
    // The open check keeps its frame, so the gift card region stays put until the check ends.
    if (name === 'gift-cards' && GIFT_ACTIVE.has(gift.state)) {
      gift.skipped = true;
      continue;
    }
    if (name === 'gift-cards') gift.skipped = false;
    const incoming = doc.querySelector(`[data-region="${name}"]`);
    const current = document.querySelector(`[data-region="${name}"]`);
    if (!incoming || !current) {
      if (incoming && !current && name !== 'contact-extra') window.location.reload();
      continue;
    }
    const hadFocus = current.contains(document.activeElement);
    const keepEditing = name === 'delivery' && deliveryEditing(current);
    if (keepEditing && incoming.getAttribute('data-state') === 'idle') continue;
    // Typing in the billing form survives a refresh caused by another section. Its own save always swaps.
    if (name === 'billing' && options.focusRegion !== 'billing' && deliveryEditing(current)) continue;
    current.replaceWith(document.importNode(incoming, true));
    if (hadFocus && options.focusRegion !== name) {
      const heading = $(`[data-region="${name}"] h2`);
      if (heading instanceof HTMLElement) focusElement(heading);
    }
  }
  if (options.focusRegion) {
    const target = $(`[data-region="${options.focusRegion}"] [data-autofocus], [data-region="${options.focusRegion}"] h2`);
    if (target instanceof HTMLElement) focusElement(target);
  }
  syncSummaryPanel();
  applyState(next.state);
  wireRegions();
  renderGift();
  holdQueuedForms();
  const due = `${boot.labels.amountDue} ${formatMoney(logic.outstandingOf(app.state))}`;
  announce(options.announcePrefix ? `${options.announcePrefix} ${due}` : due);
  maybeAutoRequote();
  return true;
}

/** @param {Element} region */
function deliveryEditing(region) {
  return region.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement;
}

function syncSummaryPanel() {
  const panel = $('[data-summary]');
  if (!(panel instanceof HTMLDetailsElement)) return;
  panel.open = window.matchMedia('(min-width: 1024px)').matches || panel.hasAttribute('data-user-open');
}

// ----- Generic job forms -----

/** @type {Record<string, (form: HTMLFormElement) => unknown>} */
const bodies = {
  contact: () => {
    const c = contact();
    return { name: c.name || undefined, email: c.email || undefined, phone: c.phone || undefined };
  },
  discount: (form) => ({ promotion_code: field(form, 'promotion_code') }),
  'discount-remove': (form) => ({ order_discount_ids: [field(form, 'order_discount_id')] }),
  'delivery-quote': (form) => ({
    destination_address: {
      line1: field(form, 'line1'),
      ...(field(form, 'line2') ? { line2: field(form, 'line2') } : {}),
      city: field(form, 'city'),
      state: field(form, 'state').toUpperCase(),
      postal_code: field(form, 'postal_code'),
      country: field(form, 'country') || 'US',
    },
  }),
  'billing-address': (form) => ({
    line1: field(form, 'line1'),
    ...(field(form, 'line2') ? { line2: field(form, 'line2') } : {}),
    city: field(form, 'city'),
    state: field(form, 'state').toUpperCase(),
    postal_code: field(form, 'postal_code'),
    country: 'US',
  }),
  'pickup-locations': (form) => ({ postal_code: field(form, 'postal_code'), country: 'US' }),
  'delivery-select': (form) => {
    const mode = $('[data-delivery-modes] input:checked');
    const shipping = !(mode instanceof HTMLInputElement) || mode.value !== 'pickup';
    const c = contact();
    const name = shipping ? value('ship-name') || c.name : c.name;
    const recipient = { name, ...(c.email ? { email: c.email } : {}), ...(c.phone ? { phone: c.phone } : {}) };
    const pickup = form.hasAttribute('data-pickup-select') ? $('input[type="radio"]:checked', form) : null;
    // A pickup location is discovered by search, so the server quotes it before it selects.
    if (pickup instanceof HTMLInputElement) return { pickup_location_id: pickup.value, recipient };
    return {
      choices: $$('input[type="radio"]:checked', form).map((input) => ({
        delivery_choice_group_id: input.getAttribute('data-group-id') ?? '',
        delivery_option_id: /** @type {HTMLInputElement} */ (input).value,
      })),
      recipient,
    };
  },
  'gift-card': (form) => ({ gift_card_code: field(form, 'gift_card_code') }),
  'gift-card-remove': () => ({}),
  tip: (form) => {
    const choice = $('input[name="tip"]:checked', form);
    const selected = choice instanceof HTMLInputElement ? choice.value : 'none';
    if (selected === 'none') return { clear: true };
    if (selected === 'custom') return { amount: field(form, 'amount') };
    return { percent: Number(selected) };
  },
  'verification-confirm': (form) => ({ code: field(form, 'code') }),
};

/** @type {Record<string, string>} */
const paths = {
  contact: '/contact',
  discount: '/discount',
  'discount-remove': '/discount/remove',
  'delivery-quote': '/delivery/quote',
  'billing-address': '/billing-address',
  'pickup-locations': '/pickup-locations',
  'delivery-select': '/delivery/select',
  'gift-card': '/gift-card',
  tip: '/tip',
  'verification-confirm': '/verification/confirm',
};

/** @type {Record<string, string>} */
const errorTargets = {
  discount: 'discount',
  'discount-remove': 'discount',
  'delivery-quote': 'delivery',
  'billing-address': 'billing',
  'pickup-locations': 'delivery',
  'delivery-select': 'delivery',
  'gift-card': 'gift-card',
  'gift-card-remove': 'gift-card',
  tip: 'tip',
  'verification-confirm': 'verification',
};

/** @type {Record<string, string>} */
const fallbackKeys = {
  discount: 'discount_invalid',
  'discount-remove': 'discount_invalid',
  'gift-card': 'gift_card_unavailable',
  'delivery-quote': 'delivery_service_unavailable',
  'pickup-locations': 'delivery_service_unavailable',
  'delivery-select': 'delivery_service_unavailable',
  tip: 'tip_invalid',
  'verification-confirm': 'returning_code_invalid',
};

/**
 * @param {HTMLFormElement} form
 * @param {string} name
 */
function field(form, name) {
  const input = form.elements.namedItem(name);
  return input instanceof HTMLInputElement ? input.value.trim() : '';
}

/**
 * @param {string} target
 * @param {string} text
 */
function showJobError(target, text) {
  const node = $(`[data-job-error="${target}"]`);
  if (node) {
    node.textContent = text;
    node.toggleAttribute('hidden', !text);
  } else if (text) {
    showMessage(text, false);
  }
  if (target === 'gift-card') {
    // The field points at its error while one is showing.
    const input = document.getElementById('gift-card-code');
    if (input instanceof HTMLInputElement && node?.id) {
      if (text) input.setAttribute('aria-describedby', node.id);
      else input.removeAttribute('aria-describedby');
    }
  }
}

/**
 * The first billing field that fails, in form order, or an empty string.
 * @param {HTMLFormElement} form
 */
function billingFailure(form) {
  for (const name of ['line1', 'city', 'state', 'postal_code']) if (!field(form, name)) return name;
  if (!/^[A-Za-z]{2}$/.test(field(form, 'state'))) return 'state';
  if (!/^\d{5}(-\d{4})?$/.test(field(form, 'postal_code'))) return 'postal_code';
  return '';
}

/**
 * Marks only the failing billing field invalid and moves focus to it. An empty name clears every mark.
 * @param {HTMLFormElement} form
 * @param {string} name
 */
function markBillingInvalid(form, name) {
  for (const input of $$('input:not([type="hidden"])', form)) {
    if (!(input instanceof HTMLInputElement)) continue;
    if (input.name === name) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  const bad = name ? form.elements.namedItem(name) : null;
  if (bad instanceof HTMLInputElement) bad.focus();
}

/**
 * @param {string} kind
 * @param {HTMLFormElement} form
 */
function validateJobForm(kind, form) {
  if (kind === 'discount' && !field(form, 'promotion_code')) return msg('discount_required');
  if (kind === 'gift-card' && !field(form, 'gift_card_code')) return msg('gift_card_required');
  if (kind === 'delivery-quote') {
    for (const name of ['line1', 'city', 'state', 'postal_code']) if (!field(form, name)) return msg('delivery_address_incomplete');
    if (!/^\d{5}(-\d{4})?$/.test(field(form, 'postal_code'))) return msg('delivery_postal_code_required');
  }
  if (kind === 'billing-address') {
    const failed = billingFailure(form);
    if (failed) return msg(failed === 'postal_code' && field(form, 'postal_code') ? 'billing_postal_code_required' : 'billing_address_incomplete');
  }
  if (kind === 'pickup-locations' && !/^\d{5}(-\d{4})?$/.test(field(form, 'postal_code'))) return msg('delivery_postal_code_required');
  if (kind === 'delivery-select') {
    const groups = new Set($$('fieldset[data-group-id]', form).map((set) => set.getAttribute('data-group-id')));
    const chosen = new Set($$('input[type="radio"]:checked', form).map((input) => input.getAttribute('data-group-id')));
    if (chosen.size < groups.size || chosen.size === 0) return msg('delivery_choice_required');
  }
  if (kind === 'tip') {
    const choice = $('input[name="tip"]:checked', form);
    if (choice instanceof HTMLInputElement && choice.value === 'custom' && !/^\d+(\.\d{1,2})?$/.test(field(form, 'amount'))) return msg('tip_invalid');
  }
  if (kind === 'verification-confirm' && !/^\d{6}$/.test(field(form, 'code'))) return msg('code_required');
  return '';
}

/** @param {SubmitEvent} event */
async function onJobSubmit(event) {
  const target = event.target;
  if (!(target instanceof HTMLFormElement)) return;
  const kind = target.getAttribute('data-job-form');
  if (!kind) return;
  event.preventDefault();
  if (app.locked) {
    // The order is frozen while a payment finishes. Nothing is sent.
    showJobError(errorTargets[kind] ?? 'payment', msg('sections_locked'));
    return;
  }
  if (kind === 'contact') {
    await saveContact();
    return;
  }
  if (kind === 'gift-card') {
    // Apply is off while a check is open. A new Apply starts clean after a terminal state.
    if (GIFT_ACTIVE.has(gift.state)) return;
    gift.state = 'none';
    renderGift();
  }
  const problem = validateJobForm(kind, target);
  const errorTarget = errorTargets[kind] ?? 'payment';
  if (problem) {
    showJobError(errorTarget, problem);
    if (kind === 'billing-address') {
      markBillingInvalid(target, billingFailure(target));
      return;
    }
    const first = $('input:not([type="hidden"]):not([type="radio"])', target);
    if (first instanceof HTMLElement && problem) first.setAttribute('aria-invalid', 'true');
    return;
  }
  if (kind === 'billing-address') markBillingInvalid(target, '');
  showJobError(errorTarget, '');
  const button = /** @type {HTMLElement | null} */ ($('button[type="submit"]', target));
  const path = kind === 'gift-card-remove' ? `/gift-card/${encodeURIComponent(target.action.split('/gift-card/')[1]?.split('/')[0] ?? '')}/remove` : paths[kind];
  if (!path) return;
  holdJobButton(button);
  const body = bodies[kind]?.(target) ?? {};
  queuedForms.set(kind, (queuedForms.get(kind) ?? 0) + 1);
  const paysSent = app.paysSent;
  try {
    await uiJobs.run(() => runJob(kind, path, body, target, paysSent));
  } finally {
    const left = (queuedForms.get(kind) ?? 1) - 1;
    if (left > 0) queuedForms.set(kind, left);
    else queuedForms.delete(kind);
    // An earlier job's swap may have replaced this form, so its live replacement is released too.
    if (left <= 0) for (const live of [button, ...jobButtons(kind)]) releaseJobButton(live);
    if (kind === 'gift-card') renderGift();
  }
}

/** @param {string} kind */
function jobButtons(kind) {
  return $$(`form[data-job-form="${kind}"] button[type="submit"]`);
}

/**
 * Disables a job's submit button while its job waits or runs. A button the server rendered
 * disabled, or one held by the payment lock, is left alone.
 * @param {Element | null} button
 */
function holdJobButton(button) {
  if (!(button instanceof HTMLButtonElement) || (button.disabled && !button.hasAttribute('data-job-queued'))) return;
  setBusy(button, true);
  button.disabled = true;
  button.setAttribute('data-job-queued', '');
}

/** @param {Element | null} button */
function releaseJobButton(button) {
  if (!(button instanceof HTMLButtonElement) || !button.hasAttribute('data-job-queued')) return;
  button.removeAttribute('data-job-queued');
  setBusy(button, false);
  // A payment that started meanwhile keeps it disabled until the sections unlock.
  if (app.locked) button.setAttribute('data-locked-by-payment', '');
  else button.disabled = false;
}

/** A region swap renders fresh forms. Those with a job still queued stay busy so they are not sent twice. */
function holdQueuedForms() {
  for (const kind of queuedForms.keys()) for (const button of jobButtons(kind)) holdJobButton(button);
}

/**
 * Sends one job. Runs inside `uiJobs`, so it must not wait for another queued job.
 * The body was read when the form was submitted; the form itself may have been replaced since.
 * A job submitted before Pay still runs while Pay waits behind it. Once a pay request has gone out, the lock holds.
 * @param {string} kind @param {string} path @param {unknown} body @param {HTMLFormElement} target @param {number} paysSent
 */
async function runJob(kind, path, body, target, paysSent) {
  /** @type {JobResult} */
  let result;
  do {
    if (app.locked && app.paysSent !== paysSent) {
      showJobError(errorTargets[kind] ?? 'payment', msg('sections_locked'));
      return;
    }
    result = await request('POST', path, body);
  } while (!result.ok && (await onJobError(kind, result)) === 'retry');
  if (!result.ok) return;
  app.quoteRetries = 0;
  if (kind === 'gift-card' && result.gift_challenge) {
    // Flint wants a check first. The code stays in the field and the order is unchanged.
    if (result.state) applyState(result.state);
    beginGiftChallenge(result.gift_challenge, /** @type {{ gift_card_code: string }} */ (body).gift_card_code);
    return;
  }
  if (kind === 'gift-card') {
    const input = target.elements.namedItem('gift_card_code');
    if (input instanceof HTMLInputElement) input.value = '';
  }
  const refreshed = await refreshRegions({ focusRegion: focusAfter(kind), announcePrefix: kind === 'gift-card' ? msg('gift_card_applied') : undefined });
  // The address is saved but the page could not read the result. Say so instead of leaving the old form.
  if (kind === 'billing-address' && !refreshed) {
    showJobError('billing', msg('network_error'));
    return;
  }
  if (app.afterQuote && (kind === 'delivery-quote' || kind === 'pickup-locations')) {
    showJobError('delivery', app.afterQuote);
    app.afterQuote = '';
  }
  if (kind === 'verification-confirm') {
    // A signup's checkout now acts for the buyer's customer. The card stays in the form, so Pay works straight away.
    if (app.state.kind === 'subscription' && $('[data-testid="sf-payment-message"]')?.textContent === msg('customer_verification_required')) hideMessage();
    await loadSavedMethods();
  }
  // The pay form is only on the page once tax has a location. Load it the way a new region is loaded.
  if (kind === 'billing-address' && !payForm() && logic.taxLocationState(app.state) !== 'needed') {
    // The reload drops focus, so the next load puts it back on the billing heading once.
    try { sessionStorage.setItem(BILLING_FOCUS_KEY, REF); } catch { /* focus is a courtesy */ }
    window.location.reload();
  }
}

/** @param {string} kind */
function focusAfter(kind) {
  if (kind.startsWith('delivery') || kind === 'pickup-locations') return 'delivery';
  if (kind === 'billing-address') return 'billing';
  if (kind.startsWith('discount')) return 'discount';
  if (kind.startsWith('gift-card')) return 'gift-cards';
  if (kind === 'tip') return 'tip';
  return undefined;
}

/**
 * @param {string} kind
 * @param {JobResult} result
 * @returns {Promise<'retry' | void>} `retry` sends the same request again within the same job
 */
async function onJobError(kind, result) {
  const code = result.error?.code ?? '';
  const target = errorTargets[kind] ?? 'payment';
  if (result.state) applyState(result.state);
  if (kind === 'gift-card' && code === 'GIFT_CARD_CHALLENGE_ORIGIN_REQUIRED') {
    // The app replaced the checkout session so Flint can verify codes. The code stays in the field.
    await endGiftChallenge('origin_required', { refresh: true, text: msg('gift_challenge_origin_required') });
    return;
  }
  if (kind === 'gift-card' && code === 'GIFT_CARD_CHALLENGE_UNAVAILABLE') {
    await endGiftChallenge('unavailable', { text: msg('gift_card_challenge_required') });
    return;
  }
  if (kind === 'gift-card' && result.error?.kind === 'conflict' && errorKey(result.error) === 'generic_error') {
    showJobError(target, msg('gift_card_apply_again'));
    await refreshRegions();
    return;
  }
  if (kind === 'delivery-select' && (code === 'DELIVERY_QUOTE_EXPIRED' || code === 'DELIVERY_QUOTE_STALE' || code === 'DELIVERY_SELECTION_CHANGED')) {
    app.afterQuote = msg('delivery_prices_changed');
    showJobError(target, app.afterQuote);
    await requoteLastAddress();
    return;
  }
  if ((kind === 'delivery-quote' || kind === 'pickup-locations') && code === 'DELIVERY_SERVICE_UNAVAILABLE' && app.quoteRetries < 1) {
    app.quoteRetries += 1;
    showJobError(target, msg('delivery_service_unavailable'));
    await new Promise((resolve) => window.setTimeout(resolve, 2000));
    showJobError(target, '');
    return 'retry';
  }
  showJobError(target, errorText(result.error, fallbackKeys[kind]));
}

// ----- Gift card challenge -----

const giftInput = () => /** @type {HTMLInputElement | null} */ ($('#gift-card-code'));
const giftPanel = () => $('[data-gift-challenge]');

/** Makes the page match `gift.state`. Safe to call at any time, including after a region swap. */
function renderGift() {
  const active = GIFT_ACTIVE.has(gift.state);
  $('[data-region="gift-cards"]')?.setAttribute('data-challenge-state', gift.state);
  const panel = giftPanel();
  if (panel) {
    panel.hidden = !active;
    panel.setAttribute('data-state', active ? gift.state : 'none');
    const status = $('[data-gift-challenge-status]', panel);
    if (status) status.textContent = gift.state === 'slow' ? msg('gift_challenge_slow') : gift.state === 'checking' ? msg('gift_challenge_checking') : '';
    const alert = $('[data-gift-challenge-message]', panel);
    if (alert) {
      const text = gift.state === 'failed' ? msg('gift_challenge_failed') : gift.state === 'expired' ? msg('gift_challenge_expired') : '';
      alert.textContent = text;
      alert.hidden = !text;
    }
    $('[data-gift-challenge-retry]', panel)?.toggleAttribute('hidden', !['slow', 'failed', 'expired'].includes(gift.state));
    $('[data-gift-challenge-cancel]', panel)?.toggleAttribute('hidden', !active || gift.state === 'checking');
    $('[data-gift-challenge-host]', panel)?.toggleAttribute('hidden', gift.state !== 'loading' && gift.state !== 'slow');
  }
  const input = giftInput();
  if (input) {
    input.readOnly = active;
    if (active) input.setAttribute('aria-readonly', 'true');
    else input.removeAttribute('aria-readonly');
  }
  const apply = $('form[data-job-form="gift-card"] button[type="submit"]');
  if (apply instanceof HTMLButtonElement && !apply.hasAttribute('data-locked-by-payment')) {
    apply.disabled = active;
    apply.setAttribute('aria-busy', gift.state === 'checking' ? 'true' : 'false');
  }
}

/** Frames one check may mount, from the boot block. */
function giftMaxMounts() {
  return boot.gift_challenge?.max_mounts ?? 3;
}

function mountGiftFrame() {
  gift.frame?.unmount();
  gift.frame = null;
  gift.generation += 1;
  const generation = gift.generation;
  const host = $('[data-gift-challenge-host]');
  const view = gift.view;
  const config = boot.gift_challenge;
  if (!(host instanceof HTMLElement) || !view || !config) {
    void endGiftChallenge('unavailable', { text: msg('gift_card_challenge_required') });
    return;
  }
  host.replaceChildren();
  gift.frame = mountChallengeFrame(
    host,
    view,
    { origin: config.origin, slow_after_ms: config.slow_after_ms, title: msg('gift_challenge_frame_title'), testid: 'sf-gift-challenge-frame' },
    (event) => {
      if (generation === gift.generation) onGiftFrameEvent(event);
    },
  );
}

/**
 * @param {GiftChallengeView} view
 * @param {string} code
 */
function beginGiftChallenge(view, code) {
  gift.view = view;
  gift.code = code;
  // The field shows the code being checked, as it would had no earlier job replaced the region.
  const input = giftInput();
  if (input) input.value = code;
  gift.held = null;
  gift.mounts = 1;
  gift.state = 'loading';
  renderGift();
  mountGiftFrame();
  focusElement($('#gift-challenge-intro'));
}

/** @param {import('./gift-challenge.js').FrameEvent} event */
function onGiftFrameEvent(event) {
  switch (event.kind) {
    case 'slow':
      if (gift.state === 'loading') {
        gift.state = 'slow';
        renderGift();
      }
      break;
    case 'completed':
      void submitGiftProof(event.proof);
      break;
    case 'failed':
      if (event.reason === 'verification_failed' && gift.mounts < giftMaxMounts()) {
        gift.state = 'failed';
        renderGift();
        focusElement($('[data-gift-challenge-message]'));
      } else {
        // Either the frame cannot run, or this was the last frame the check allows. Try again could
        // only lead here, so end now. The cap counts mounts, not failures.
        void endGiftChallenge('unavailable', { text: msg('gift_card_challenge_required') });
      }
      break;
    case 'expired':
      gift.state = 'expired';
      renderGift();
      focusElement($('[data-gift-challenge-message]'));
      break;
  }
}

/**
 * Sends the proof to this app once. The proof is a parameter and a request body, nothing else.
 * @param {string} proof
 */
async function submitGiftProof(proof) {
  const view = gift.view;
  const code = gift.code;
  // The frame is gone. Keep focus on the instruction if it was inside the frame.
  gift.frame = null;
  // A payment still waiting for earlier jobs yields to this check; see payWith.
  if (app.locked && app.paymentState !== 'submitting') {
    leaveGift('none');
    return;
  }
  if (!view || !code) {
    await endGiftChallenge('unavailable', { text: msg('gift_card_challenge_required') });
    return;
  }
  gift.state = 'checking';
  renderGift();
  if (!document.activeElement || document.activeElement === document.body) focusElement($('#gift-challenge-intro'));
  const generation = gift.generation;
  // A check that ended while this waited for its turn sends nothing.
  const result = await uiJobs.run(() => (generation === gift.generation ? request('POST', '/gift-card/challenge', { challenge_id: view.challenge_id, gift_card_code: code, proof }) : null));
  if (!result || generation !== gift.generation) return;
  await onGiftProofResult(result);
}

/** @param {JobResult} result */
async function onGiftProofResult(result) {
  if (result.state) applyState(result.state);
  if (result.ok && result.gift_challenge) {
    // Flint rejected the proof and sent a fresh check. Try again uses it without another Apply.
    gift.held = result.gift_challenge;
    gift.state = 'expired';
    renderGift();
    focusElement($('[data-gift-challenge-message]'));
    return;
  }
  if (result.ok) {
    leaveGift('none');
    const input = giftInput();
    if (input) input.value = '';
    gift.skipped = false;
    await refreshRegions({ focusRegion: 'gift-cards', announcePrefix: msg('gift_card_applied') });
    return;
  }
  const error = result.error;
  const code = error?.code ?? '';
  if (code === 'GIFT_CHALLENGE_EXPIRED') {
    gift.held = null;
    gift.state = 'expired';
    renderGift();
    focusElement($('[data-gift-challenge-message]'));
  } else if (code === 'GIFT_CARD_CHALLENGE_ORIGIN_REQUIRED') {
    await endGiftChallenge('origin_required', { refresh: true, text: msg('gift_challenge_origin_required') });
  } else if (code === 'GIFT_CARD_CHALLENGE_UNAVAILABLE') {
    await endGiftChallenge('unavailable', { text: msg('gift_card_challenge_required') });
  } else if (result.transport || error?.kind === 'unknown_outcome') {
    // The proof is never sent again. The next Apply of the same code settles what happened.
    await endGiftChallenge('unconfirmed', { text: msg('gift_challenge_unconfirmed') });
  } else if (result.status === 429 || error?.kind === 'rate_limited') {
    await endGiftChallenge('none', { text: msg('rate_limited') });
  } else if (['GIFT_CHALLENGE_SESSION_CHANGED', 'GIFT_CHALLENGE_CODE_CHANGED', 'GIFT_CHALLENGE_ORDER_CHANGED', 'ORDER_CHANGED_REFRESH_REQUIRED'].includes(code) || (error?.kind === 'conflict' && errorKey(error) === 'generic_error')) {
    await endGiftChallenge('none', { refresh: true, text: msg('gift_card_apply_again') });
  } else {
    await endGiftChallenge('none', { text: errorText(error, 'gift_card_unavailable') });
  }
}

/**
 * Removes the frame and returns the section to a resting state. The code field stays as it is.
 * @param {'none' | 'unavailable' | 'origin_required' | 'unconfirmed'} next
 */
function leaveGift(next) {
  gift.generation += 1;
  gift.frame?.unmount();
  gift.frame = null;
  gift.view = null;
  gift.held = null;
  gift.code = '';
  gift.mounts = 0;
  gift.state = next;
  renderGift();
  $('[data-gift-challenge-host]')?.replaceChildren();
}

/**
 * Ends the check, syncs the region if a swap was skipped, shows the line, and returns to the field.
 * @param {'none' | 'unavailable' | 'origin_required' | 'unconfirmed'} next
 * @param {{ text?: string, refresh?: boolean }} [options]
 */
async function endGiftChallenge(next, options = {}) {
  leaveGift(next);
  if (options.refresh || gift.skipped) {
    gift.skipped = false;
    // The swap replaces the field, so the typed code is put back afterwards.
    const code = giftInput()?.value ?? '';
    await refreshRegions();
    const input = giftInput();
    if (input && code) input.value = code;
  }
  renderGift();
  showJobError('gift-card', options.text ?? '');
  giftInput()?.focus();
}

function retryGiftChallenge() {
  const state = gift.state;
  if (state === 'slow' || state === 'failed') {
    // Reached from slow at the cap. A failed frame at the cap has already ended the check.
    if (gift.mounts >= giftMaxMounts()) {
      void endGiftChallenge('unavailable', { text: msg('gift_card_challenge_required') });
      return;
    }
    gift.mounts += 1;
    gift.state = 'loading';
    renderGift();
    mountGiftFrame();
    focusElement($('#gift-challenge-intro'));
  } else if (state === 'expired') {
    const held = gift.held;
    if (held) {
      beginGiftChallenge(held, gift.code);
      return;
    }
    // Apply the same code again. This starts a new check and drops the old one.
    const form = $('form[data-job-form="gift-card"]');
    leaveGift('none');
    if (form instanceof HTMLFormElement) form.requestSubmit();
  }
}

function cancelGiftChallenge() {
  if (!GIFT_ACTIVE.has(gift.state) || gift.state === 'checking') return;
  void endGiftChallenge('none');
}

function wireGiftChallenge() {
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('[data-gift-challenge-retry]')) retryGiftChallenge();
    else if (target.closest('[data-gift-challenge-cancel]')) cancelGiftChallenge();
  });
  document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (event.key !== 'Escape' || !(target instanceof Element) || !target.closest('[data-gift-challenge]')) return;
    if (!GIFT_ACTIVE.has(gift.state) || gift.state === 'checking') return;
    event.preventDefault();
    cancelGiftChallenge();
  });
}

// ----- Contact -----

async function saveContact() {
  await uiJobs.coalesce('contact', async () => {
    if (!contactEdits.dirty && app.state.order.buyer_contact?.email) return;
    const c = contact();
    if (c.email && !logic.looksLikeEmail(c.email)) return;
    const revision = contactEdits.snapshot();
    const result = await request('POST', '/contact', { name: c.name || undefined, email: c.email || undefined, phone: c.phone || undefined });
    if (result.ok) {
      contactEdits.acknowledge(revision);
      if (result.state) app.state = { ...result.state };
    }
    refreshPayControls();
    maybeStartVerification(c.email);
  });
}

/** @param {string} email */
function maybeStartVerification(email) {
  // A subscription signup that acts for no customer: when the email belongs to an existing customer, Flint needs the
  // buyer to confirm it with a code before the renewal card can be saved.
  const signup = signupNeedsIdentity();
  if (!signup && !app.state.session.save_payment_method_requires_verification) return;
  const key = email.toLowerCase();
  if (!logic.looksLikeEmail(email) || app.verifiedEmail === key) return;
  app.verifiedEmail = key;
  void uiJobs.run(async () => {
    // This waited behind other jobs. If the buyer changed the email or started paying, it is dropped,
    // and a later save of the same email may start it again.
    if (value('contact-email').toLowerCase() !== key || app.locked || app.busy) {
      if (app.verifiedEmail === key) app.verifiedEmail = '';
      return;
    }
    // For a signup, Flint emails a code only when the email belongs to an existing customer, so the code step can
    // come before the card. Otherwise it opens details the buyer saved earlier.
    const purpose = signup ? 'save_payment_method' : 'use_saved_payment_methods';
    const result = await request('POST', '/verification', { purpose, channel: 'auto', email });
    if (result.ok) await refreshRegions();
    // A refusal (nothing sent) and other failures show nothing: this never holds payment. A signup that still needs
    // a code is asked for one when Pay is pressed.
  });
}

function signupNeedsIdentity() {
  return app.state.kind === 'subscription' && !app.state.order.customer_id;
}

/** Emails the signup code that payment asked for and shows the code step. */
async function requestSignupCode() {
  const email = value('contact-email').trim();
  // A code sent for this email as the buyer left the field still works, so it is not sent again. The stored code's
  // own email decides, not the last email an automatic request was tried for, which may have failed.
  const open = logic.signupCodeOpenFor(app.state, email);
  app.verifiedEmail = email.toLowerCase();
  if (!open) {
    const sent = await request('POST', '/verification', { purpose: 'save_payment_method', channel: 'email', email });
    if (!sent.ok) {
      setPaymentState('ready', { message: errorText(sent.error, 'customer_verification_unavailable') });
      return;
    }
  }
  await refreshRegions();
  setPaymentState('ready', { message: msg('customer_verification_required'), focus: false });
  document.getElementById('returning-code')?.focus();
}

function wireContact() {
  for (const id of ['contact-name', 'contact-email', 'contact-phone']) {
    const input = document.getElementById(id);
    if (!(input instanceof HTMLInputElement) || input.dataset.wired) continue;
    input.dataset.wired = 'true';
    input.addEventListener('input', () => {
      contactEdits.mark();
      refreshPayControls();
    });
    input.addEventListener('blur', () => {
      if (id === 'contact-email' && input.value && !logic.looksLikeEmail(input.value)) {
        input.setAttribute('aria-invalid', 'true');
        return;
      }
      input.removeAttribute('aria-invalid');
      void saveContact();
    });
  }
}

// ----- Region wiring (re-run after every swap) -----

function wireRegions() {
  wireContact();
  for (const radio of $$('[data-delivery-modes] input[name="delivery-mode"]')) {
    if (!(radio instanceof HTMLInputElement) || radio.dataset.wired) continue;
    radio.dataset.wired = 'true';
    radio.addEventListener('change', () => {
      const mode = radio.value;
      $('[data-region="delivery"]')?.setAttribute('data-mode', mode);
      for (const panel of $$('[data-delivery-panel]')) panel.toggleAttribute('hidden', panel.getAttribute('data-delivery-panel') !== mode);
    });
  }
  for (const input of $$('form[data-job-form="billing-address"] input')) {
    if (!(input instanceof HTMLInputElement) || input.dataset.wired) continue;
    input.dataset.wired = 'true';
    input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
  }
  for (const button of $$('[data-billing-change]')) {
    if (!(button instanceof HTMLButtonElement) || button.dataset.wired) continue;
    button.dataset.wired = 'true';
    button.addEventListener('click', () => {
      const edit = document.getElementById('billing-edit');
      if (!edit) return;
      const open = edit.hasAttribute('hidden');
      edit.toggleAttribute('hidden', !open);
      button.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) $('input:not([type="hidden"])', edit)?.focus();
    });
  }
  for (const button of $$('[data-delivery-change]')) {
    if (!(button instanceof HTMLButtonElement) || button.dataset.wired) continue;
    button.dataset.wired = 'true';
    button.addEventListener('click', () => {
      const edit = document.getElementById('delivery-edit');
      if (!edit) return;
      const open = edit.hasAttribute('hidden');
      edit.toggleAttribute('hidden', !open);
      button.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) $('input:not([type="hidden"])', edit)?.focus();
    });
  }
  for (const form of $$('form[data-job-form="delivery-select"]')) {
    if (!(form instanceof HTMLFormElement) || form.dataset.wired) continue;
    form.dataset.wired = 'true';
    const groups = new Set($$('fieldset[data-group-id]', form).map((set) => set.getAttribute('data-group-id')));
    form.addEventListener('click', (event) => {
      const input = event.target;
      // A pointer click on the only choice group submits. Arrow keys only move the selection.
      if (!form.hasAttribute('data-no-autosubmit') && groups.size === 1 && input instanceof HTMLInputElement && input.type === 'radio' && event.detail > 0) form.requestSubmit();
    });
  }
  for (const link of $$('[data-focus-phone]')) {
    if (!(link instanceof HTMLAnchorElement) || link.dataset.wired) continue;
    link.dataset.wired = 'true';
    link.addEventListener('click', (event) => {
      event.preventDefault();
      document.getElementById('contact-phone')?.focus();
    });
  }
  const tip = $('form[data-job-form="tip"]');
  if (tip instanceof HTMLFormElement && !tip.dataset.wired) {
    tip.dataset.wired = 'true';
    tip.addEventListener('click', (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || input.name !== 'tip') return;
      $('[data-tip-custom]', tip)?.toggleAttribute('hidden', input.value !== 'custom');
      if (input.value === 'custom') document.getElementById('tip-custom')?.focus();
      else if (event.detail > 0) tip.requestSubmit();
    });
  }
  for (const button of $$('[data-returning-skip]')) {
    if (!(button instanceof HTMLButtonElement) || button.dataset.wired) continue;
    button.dataset.wired = 'true';
    button.addEventListener('click', () => {
      $('[data-region="contact-extra"]')?.replaceChildren();
      document.getElementById('contact-email')?.focus();
    });
  }
  for (const button of $$('[data-returning-email]')) {
    if (!(button instanceof HTMLButtonElement) || button.dataset.wired) continue;
    button.dataset.wired = 'true';
    button.addEventListener('click', async () => {
      if (button.getAttribute('aria-busy') === 'true') return;
      setBusy(button, true);
      await uiJobs.run(async () => {
        // The email is read at its turn, after the contact save that leaving the field queued.
        const purpose = app.state.verification?.purpose === 'save_payment_method' ? 'save_payment_method' : 'use_saved_payment_methods';
        const result = await request('POST', '/verification', { purpose, channel: 'email', email: value('contact-email') });
        setBusy(button, false);
        if (result.ok) await refreshRegions();
        else showJobError('verification', errorText(result.error, 'customer_verification_unavailable'));
      });
    });
  }
  for (const radio of $$('[data-saved-methods] input[name="payment-source"]')) {
    if (!(radio instanceof HTMLInputElement) || radio.dataset.wired) continue;
    radio.dataset.wired = 'true';
    radio.addEventListener('change', refreshPayControls);
  }
}

// ----- Saved payment methods -----

/**
 * @param {string} tag
 * @param {Record<string, string>} [attrs]
 * @param {...(Node | string)} children
 */
function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, attr] of Object.entries(attrs)) node.setAttribute(name, attr);
  node.append(...children);
  return node;
}

/** @param {{ payment_method_id: string, card?: { brand: string, exp_month: number, exp_year: number, last4: string } | null }[]} methods */
function renderSavedMethods(methods) {
  const region = $('[data-region="saved-methods"]');
  if (!region) return;
  const cards = methods.filter((method) => method.card);
  region.replaceChildren();
  if (!cards.length) return;
  const fieldset = h('fieldset', { class: 'choice-group', 'data-saved-methods': '' }, h('legend', {}, boot.labels.savedLegend));
  cards.forEach((method, index) => {
    const card = /** @type {NonNullable<typeof method.card>} */ (method.card);
    const label = boot.labels.savedMethod
      .replace('{brand}', card.brand.charAt(0).toUpperCase() + card.brand.slice(1))
      .replace('{last4}', card.last4)
      .replace('{month}', String(card.exp_month).padStart(2, '0'))
      .replace('{year}', String(card.exp_year).slice(-2));
    const input = h('input', { type: 'radio', name: 'payment-source', value: method.payment_method_id, 'data-testid': `sf-saved-method-${index}` });
    if (index === 0) input.setAttribute('checked', '');
    fieldset.append(h('label', { class: 'choice' }, input, h('span', {}, label)));
  });
  fieldset.append(h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'payment-source', value: 'new', 'data-testid': 'sf-use-new-method' }), h('span', {}, boot.labels.useNewMethod)));
  region.append(fieldset);
  const first = $('input[checked]', fieldset);
  if (first instanceof HTMLInputElement) first.checked = true;
  wireRegions();
  refreshPayControls();
}

/** Saved cards are listed for a signed-in buyer whose order is bound to a customer, and after a confirmed code. */
async function loadSavedMethods() {
  if (app.state.kind !== 'order') return;
  const result = await request('GET', '/saved-methods');
  const methods = /** @type {any} */ (result.state)?.saved_methods;
  if (result.ok && Array.isArray(methods)) renderSavedMethods(methods);
}

async function requoteLastAddress() {
  const pickup = $('[data-region="delivery"]')?.getAttribute('data-mode') === 'pickup';
  const form = $(pickup ? 'form[data-job-form="pickup-locations"]' : 'form[data-job-form="delivery-quote"]');
  if (form instanceof HTMLFormElement) {
    form.requestSubmit();
    return;
  }
  await refreshRegions();
}

function maybeAutoRequote() {
  const section = $('[data-region="delivery"]');
  if (!section || section.getAttribute('data-auto-requote') !== 'true') return;
  const key = section.querySelector('[data-testid="sf-delivery-selected"]')?.getAttribute('data-selection-id') ?? 'none';
  if (app.autoRequoted === key) return;
  app.autoRequoted = key;
  const pickup = section.getAttribute('data-mode') === 'pickup';
  const form = $(pickup ? 'form[data-job-form="pickup-locations"]' : 'form[data-job-form="delivery-quote"]', section);
  const required = pickup ? ['postal_code'] : ['line1', 'city', 'postal_code'];
  if (form instanceof HTMLFormElement && required.every((name) => field(form, name))) form.requestSubmit();
}

// ----- Payment flow -----

function shippingForAffirm() {
  const selection = app.state.delivery_selection;
  const address = selection?.destination_address;
  if (!address || !selection) return null;
  const name = selection.recipient?.name || value('contact-name');
  return {
    name,
    address: { line1: address.line1, line2: address.line2, city: address.city, state: address.state, postal_code: address.postal_code, country: address.country ?? 'US' },
  };
}

/**
 * Mounts the card form for the current guidance, or keeps the one that already matches. Mounts run one at a time.
 * `quiet` keeps the settled payment state while the form is rebuilt.
 * @param {{ quiet?: boolean }} [options]
 * @returns {Promise<void>}
 */
function mountPayment(options = {}) {
  const run = (app.mounting ?? Promise.resolve()).then(() => mountOnce(options));
  app.mounting = run;
  void run.finally(() => {
    if (app.mounting === run) app.mounting = null;
  });
  return run;
}

/** @param {{ quiet?: boolean }} options */
async function mountOnce(options) {
  const guidanceSource = logic.guidanceOf(app.state)?.stripe;
  const paymentNode = document.getElementById('payment-element');
  if (!needsProcessor() || !guidanceSource || !paymentNode) {
    setPaymentState(logic.derivePaymentState(app.state) === 'ready' ? 'ready' : logic.derivePaymentState(app.state));
    return;
  }
  const elementsKey = elementsKeyOf(app.state);
  const key = JSON.stringify([elementsKey, guidanceSource.return_url, app.excludeAffirm]);
  if (app.flow && app.flowKey === key) return;
  dropFlow();
  if (!options.quiet) setPaymentState('loading');
  const amount = logic.processorMoney(app.state);
  try {
    app.flow = await createStripePayment({
      guidance: guidanceSource,
      kind: app.state.kind,
      saveOffered: Boolean($('#save-card')),
      businessName: boot.store,
      excludeAffirm: app.excludeAffirm,
      amount,
      mounts: {
        payment: paymentNode,
        wallets: document.getElementById('express-checkout'),
        walletsRegion: document.getElementById('wallets'),
        messaging: document.getElementById('affirm-messaging'),
      },
      onChange: ({ complete, type }) => {
        app.elementsComplete = complete;
        app.selectedType = type;
        refreshPayControls();
      },
      onReady: () => {
        $('[data-skeleton]')?.setAttribute('hidden', '');
        if (app.paymentState === 'loading') setPaymentState(initialRestingState());
      },
      onWalletClick: () => {
        const blockers = currentBlockers().filter((code) => !['elements_incomplete', 'billing_country_missing', 'billing_country_unsupported', 'billing_postal_code_missing', 'billing_postal_code_required'].includes(code));
        if (blockers.length) {
          showMessage(msg(blockers[0]), true);
          return false;
        }
        return true;
      },
      onWalletConfirm: async (event, makeCredential) => {
        if (app.busy) {
          event.paymentFailed?.({ reason: 'fail' });
          return;
        }
        // Like Pay: show progress and lock the order before the token and the request, whatever way they end.
        app.busy = true;
        app.collecting = true;
        setPaymentState('submitting', { message: '' });
        try {
          const made = await makeCredential();
          if (made.error || !made.credential) {
            event.paymentFailed?.({ reason: 'fail' });
            setPaymentState('ready', { message: made.error?.message || msg('stripe_error_generic') });
            return;
          }
          const ok = await payWith(made.credential, approvalOf(), 'wallet');
          if (!ok) event.paymentFailed?.({ reason: 'fail' });
        } catch {
          event.paymentFailed?.({ reason: 'fail' });
          // A state the pay result already set, such as recovery, is not replaced.
          if (app.paymentState === 'submitting') setPaymentState('ready', { message: msg('stripe_error_generic') });
        } finally {
          app.collecting = false;
          app.busy = false;
        }
      },
      getBilling: () => ({ name: value('contact-name'), email: value('contact-email'), country: affirmCountry(), postal_code: affirmPostalCode() }),
      getShipping: shippingForAffirm,
    });
    app.flowKey = key;
    app.flowElements = elementsKey;
    // The order can change while Stripe.js loads, and then the guidance read at the start is out of date.
    if (!needsProcessor()) {
      dropFlow();
      setPaymentState(logic.derivePaymentState(app.state));
      return;
    }
    if (elementsKeyOf(app.state) !== elementsKey) {
      await mountOnce({ quiet: options.quiet });
      return;
    }
    const now = logic.processorMoney(app.state);
    if (!sameMoney(now, amount)) app.flow.updateAmount(now);
    const saveCard = $('#save-card');
    if (saveCard instanceof HTMLInputElement && saveCard.checked && !saveCard.disabled) await app.flow.setSaving(true);
  } catch (error) {
    const missing = error instanceof Error && error.message === 'stripe_not_loaded';
    setPaymentState('unavailable', { message: missing ? msg('stripe_not_loaded') : msg('payments_unavailable', { store: boot.store }) });
  }
}

/** @returns {string} */
function initialRestingState() {
  const derived = logic.derivePaymentState(app.state);
  return derived === 'ready' || derived === 'declined' || derived === 'pay_remaining' ? derived : 'ready';
}

/**
 * Credential from saved list, form, or none for settlement-only orders.
 * @returns {Promise<{ credential?: { kind: string, value: string }, error?: { message?: string } }>}
 */
async function collectCredential() {
  if (!needsProcessor()) return {};
  const saved = savedChoice();
  if (saved) return { credential: { kind: 'saved_payment_method', value: saved } };
  if (!app.flow) return { error: { message: msg('payments_unavailable', { store: boot.store }) } };
  return app.flow.createCredential();
}

/** The amounts the buyer sees next to the Pay button. Pressing Pay or confirming a wallet approves them. */
function approvalOf() {
  const order = app.state.order;
  const giftCards = (order.gift_cards?.length ?? 0) > 0;
  return {
    approved_outstanding_money: app.approved,
    approved_collection_kind: logic.collectionKindOf(app.state),
    ...(giftCards && order.version !== undefined ? { approved_order_version: order.version } : {}),
    ...(giftCards && order.gift_card_estimate?.gift_card_money ? { approved_gift_card_money: order.gift_card_estimate.gift_card_money } : {}),
  };
}

/**
 * @param {{ kind: string, value: string } | null} credential
 * @param {ReturnType<typeof approvalOf>} [approval] taken when the buyer pressed Pay
 * @param {'form' | 'wallet'} [source] where the credential came from. Only a card typed into the form can be saved.
 * @returns {Promise<boolean>} true when the job was accepted
 */
async function payWith(credential, approval = approvalOf(), source = 'form') {
  const c = contact();
  const body = {
    ...(credential ? { credential } : {}),
    ...approval,
    buyer_contact: { email: c.email, ...(c.phone ? { phone: c.phone } : {}) },
    ...(source === 'form' && ($('#save-card') instanceof HTMLInputElement && /** @type {HTMLInputElement} */ ($('#save-card')).checked && !/** @type {HTMLInputElement} */ ($('#save-card')).disabled)
      ? { save_payment_method: true, ...(value('save-phone') ? { save_payment_method_phone: value('save-phone') } : {}) }
      : {}),
  };
  // Edits submitted before Pay reach the app first. Only the request is queued: recovery reads and resumes are not.
  const outcome = await uiJobs.run(async () => {
    // One of those edits started a gift card check. It needs the buyer, so this payment waits for another press.
    if (GIFT_ACTIVE.has(gift.state)) return 'check_open';
    // One of them changed what the buyer approved. Ask for a fresh press instead of paying a different amount.
    const now = approvalOf();
    if (!sameMoney(now.approved_outstanding_money, approval.approved_outstanding_money) || now.approved_collection_kind !== approval.approved_collection_kind) return 'total_changed';
    if (now.approved_order_version !== approval.approved_order_version || !sameMoney(now.approved_gift_card_money ?? null, approval.approved_gift_card_money ?? null)) return 'gift_changed';
    app.paysSent += 1;
    return request('POST', '/pay', body);
  });
  if (outcome === 'check_open') {
    setPaymentState('ready', { message: '', focus: false });
    return false;
  }
  if (outcome === 'total_changed' || outcome === 'gift_changed') return totalChanged(outcome === 'gift_changed');
  return handlePayResult(outcome);
}

/** @param {Event} event */
async function onPay(event) {
  event.preventDefault();
  if (app.busy) return;
  const blockers = currentBlockers();
  if (blockers.length) {
    refreshPayControls();
    return;
  }
  app.busy = true;
  const approval = approvalOf();
  setPaymentState('submitting', { message: '' });
  try {
    await saveContactIfDirty();
    const collected = await collectCredential();
    if (collected.error) {
      setPaymentState('ready', { message: collected.error.message || msg('stripe_error_generic') });
      return;
    }
    await payWith(collected.credential ?? null, approval);
  } finally {
    app.busy = false;
  }
}

async function saveContactIfDirty() {
  if (contactEdits.dirty) await saveContact();
}

/**
 * @param {JobResult} result
 * @returns {Promise<boolean>}
 */
async function handlePayResult(result) {
  if (!result.ok) return handlePayError(result);
  if (result.state) applyState(result.state);
  await advance(result.next ?? logic.derivePaymentState(app.state), result.client_action);
  return true;
}

/**
 * @param {JobResult} result
 * @returns {Promise<boolean>}
 */
async function handlePayError(result) {
  const error = result.error;
  const code = error?.code ?? '';
  if (result.state) applyState(result.state);
  if (isUncertain(result)) {
    showMessage(msg('finishing_payment'), false);
    // The app may already hold a saved request to replay, so ask what to do next instead of assuming a read.
    await recoverOutcome(result.next === 'resume' || result.state?.next === 'resume' ? 'resume' : 'read');
    return true;
  }
  switch (code) {
    case 'ORDER_CHANGED_REFRESH_REQUIRED':
    case 'EXPECTED_AMOUNT_REQUIRED':
      return totalChanged(error?.message_key === 'gift_card_changed' || error?.message_key === 'gift_card_allocation_changed', error?.message_key === 'tax_updated' ? 'tax_updated' : undefined);
    case 'FULFILLMENT_SELECTION_REQUIRED':
    case 'DELIVERY_RECIPIENT_REQUIRED': {
      await refreshRegions({ focusRegion: 'delivery' });
      document.getElementById('delivery-edit')?.removeAttribute('hidden');
      setPaymentState('ready', { message: msg('delivery_selection_required'), focus: false });
      return false;
    }
    case 'ORDER_PAYMENT_ATTEMPT_ACTIVE':
    case 'PAYMENT_ATTEMPT_NOT_RESUMABLE': {
      const read = await request('GET', '/attempt');
      if (read.ok) {
        if (read.state) applyState(read.state);
        await advance(read.next ?? 'wait', read.client_action);
        return true;
      }
      break;
    }
    case 'CHECKOUT_RECOVERY_RESTRICTED':
      setPaymentState('recovery', { message: msg('finishing_payment') });
      await recover();
      return true;
    case 'INVALID_CHECKOUT_SESSION':
    case 'CHECKOUT_SESSION_NOT_OPEN':
      // The page route bootstraps a replacement session or renders the expired state.
      window.location.reload();
      return false;
    case 'PAYMENT_SOURCE_UNAVAILABLE':
      app.flow?.clearPayment();
      break;
    case 'CUSTOMER_VERIFICATION_REQUIRED':
      // Nothing was charged. The buyer confirms their email with a code, then presses Pay again with the same card.
      await requestSignupCode();
      return false;
    default:
      break;
  }
  if (code.startsWith('SAVE_PAYMENT_METHOD_')) {
    const card = $('#save-card');
    if (card instanceof HTMLInputElement) card.checked = false;
    await app.flow?.setSaving(false);
  }
  if (code === 'PAYMENT_ACTION_WINDOW_TOO_SHORT' || code === 'PAYMENT_METHOD_DECLINED') {
    app.excludeAffirm = code === 'PAYMENT_METHOD_DECLINED';
  }
  setPaymentState('ready', { message: errorText(error) });
  return false;
}

/**
 * A refreshed order can rotate the return address while the Elements stay the same. The open form takes the new
 * address in place, because a rebuild would drop what was entered and a wallet sheet that is still confirming.
 */
function carryReturnUrl() {
  const source = logic.guidanceOf(app.state)?.stripe;
  if (!app.flow || !source || !needsProcessor() || elementsKeyOf(app.state) !== app.flowElements) return;
  app.flow.setReturnUrl(source.return_url);
  app.flowKey = JSON.stringify([app.flowElements, source.return_url, JSON.parse(app.flowKey || '[]')[2] ?? app.excludeAffirm]);
}

/**
 * Shows the new amount and waits for a fresh press of Pay.
 * @param {boolean} giftChanged
 * @param {string} [messageKey]
 * @returns {Promise<false>}
 */
async function totalChanged(giftChanged, messageKey) {
  await refreshRegions();
  app.approved = logic.outstandingOf(app.state);
  carryReturnUrl();
  // The refresh cannot mount while the payment is submitting, so a new processor balance brings the card form back here.
  if (needsProcessor() && (!app.flow || elementsKeyOf(app.state) !== app.flowElements) && payForm() && app.paymentState !== 'loading') {
    await mountPayment();
    if (app.paymentState === 'unavailable') return false;
  }
  app.flow?.updateAmount(logic.processorMoney(app.state));
  setPaymentState('total_changed', { message: giftChanged ? msg('gift_card_changed') : msg(messageKey ?? 'total_changed', { amount: formatMoney(app.approved) }) });
  return false;
}

/**
 * @param {string} next
 * @param {any} clientAction
 */
async function advance(next, clientAction) {
  switch (next) {
    case 'done':
      setPaymentState('succeeded');
      window.location.assign(`/checkout/${encodeURIComponent(REF)}/complete`);
      return;
    case 'bank_processing':
      setPaymentState('bank_processing');
      window.location.assign(`/checkout/${encodeURIComponent(REF)}/complete`);
      return;
    case 'authenticate':
      await authenticate(clientAction);
      return;
    case 'resume':
      await recoverOutcome('resume');
      return;
    case 'wait':
      await recoverOutcome('read');
      return;
    case 'pay_remaining':
      app.flow?.clearPayment();
      setPaymentState('pay_remaining', {
        message: msg('pay_remaining', { paid: formatMoney(app.state.order.settlement_amounts?.paid_money), remaining: formatMoney(logic.outstandingOf(app.state)) }),
      });
      return;
    case 'new_payment': {
      const code = logic.declineCode(app.state);
      app.flow?.clearPayment();
      if (logic.affirmShouldBeRemoved(code)) app.excludeAffirm = true;
      // A page that opened straight into recovery has no card form yet. Mount it before offering a new payment.
      await mountPayment();
      messageNode()?.setAttribute('data-code', code ?? '');
      setPaymentState('declined', { message: declineText(logic.declineMessageCode(app.state)) });
      return;
    }
    default:
      setPaymentState('unavailable', { message: msg('bug_checkout', { store: boot.store }) });
  }
}

/**
 * Mounting the payment form clears the message the page was served with. A page that
 * opens already declined shows it again once the form is up.
 */
function restoreDeclineMessage() {
  const code = logic.declineCode(app.state);
  messageNode()?.setAttribute('data-code', code ?? '');
  setPaymentState('declined', { focus: false, message: declineText(logic.declineMessageCode(app.state)) });
}

/** @param {string | null} code */
function declineText(code) {
  const key = (code ?? '').toLowerCase();
  const known = [
    'incorrect_cvc', 'expired_card', 'payment_method_unavailable', 'processing_error', 'payment_method_temporarily_unavailable',
    'authentication_required', 'payment_not_completed', 'payment_action_expired', 'payment_method_declined', 'bank_account_closed',
    'bank_account_not_found', 'insufficient_funds', 'bank_insufficient_funds', 'bank_debit_not_authorized', 'bank_account_restricted', 'bank_debit_limit_exceeded',
  ];
  return msg(known.includes(key) ? key : 'decline_default');
}

/**
 * Opens the pending action by its type. A `url` action is a top-level redirect to the Flint-hosted page, and
 * the buyer comes back through `/checkout/:ref/return`, which only reads the payment. A `stripe` action runs
 * Stripe.js `handleNextAction`. A page opened by that return (`onLoad`) never sends the buyer back on its own:
 * a url action still waiting shows Continue and Pay another way.
 * @param {any} clientAction
 * @param {{ onLoad?: boolean }} [options]
 */
async function authenticate(clientAction, options = {}) {
  setPaymentState('authenticating', { message: '' });
  let action = clientAction;
  if (!action) {
    const read = await request('GET', '/attempt');
    if (!read.ok) {
      await recoverOutcome('read');
      return;
    }
    if (read.state) applyState(read.state);
    if (read.next !== 'authenticate') {
      await advance(read.next ?? 'wait', undefined);
      return;
    }
    action = read.client_action;
  }
  const dedupeKey = app.pendingActionId || app.state.attempt?.pending_actions?.[0]?.pending_action_id || '';
  const seen = dedupeKey ? (app.handledActions.get(dedupeKey) ?? 0) : 0;
  if (seen > 0) {
    // This action already ran in this page. Ask Flint once more, then wait for the real outcome.
    if (seen === 1) {
      app.handledActions.set(dedupeKey, 2);
      await recoverOutcome('resume');
    } else {
      await recoverOutcome('read');
    }
    return;
  }
  if (isActionExpired(action)) {
    await abandonExpiredAction();
    return;
  }
  if (options.onLoad && action?.type === 'url') {
    await mountPayment();
    showIncomplete(logic.hasAffirmAction(app.state) ? 'affirm' : 'action');
    return;
  }
  // Flint clears the card form's guidance while an action is pending, so Stripe runs it without Elements.
  const run = await runClientAction(action, { onInvoke: () => { if (dedupeKey) app.handledActions.set(dedupeKey, 1); } });
  if (run.redirected) {
    // The page is leaving for the Flint-hosted page. Nothing to resume or read: the return route does that.
    app.redirecting = true;
    setPaymentState('authenticating', { message: '' });
    return;
  }
  if (run.expired) {
    await abandonExpiredAction();
    return;
  }
  if (!run.invoked) {
    // Nothing ran: an unknown type or an unusable action. The action is not marked as seen and a reload
    // tries it again. No more requests.
    setPaymentState('unavailable', { message: msg('bug_checkout', { store: boot.store }) });
    return;
  }
  // Resume whether or not the provider call returned an error: Flint decides the outcome.
  await recoverOutcome('resume');
}

/**
 * Shows the buyer an action that is still waiting, worded for Affirm or for any other Flint-hosted step.
 * Continue is hidden when it could not help, such as an action past its expiry that could not be cancelled.
 * @param {'affirm' | 'action'} kind
 * @param {{ continueUsable?: boolean }} [options]
 */
function showIncomplete(kind, options = {}) {
  $('[data-affirm-continue]')?.toggleAttribute('hidden', options.continueUsable === false);
  const text = kind === 'affirm' ? 'data-affirm-text' : 'data-action-text';
  const label = kind === 'affirm' ? 'data-affirm-label' : 'data-action-label';
  for (const node of $$('[data-incomplete-text], [data-dialog-body]')) node.textContent = node.getAttribute(text) ?? node.textContent;
  for (const node of $$('[data-affirm-continue], [data-dialog-confirm], [data-dialog-cancel]')) node.textContent = node.getAttribute(label) ?? node.textContent;
  setPaymentState('affirm_incomplete', { message: msg(kind === 'affirm' ? 'affirm_incomplete' : 'payment_action_incomplete'), focus: false });
}

/**
 * An action past its expiry is not opened. The open attempt is cancelled, with a few tries, and the buyer gets
 * the card form back with the same "try again" message Flint gives for a lapsed action.
 */
async function abandonExpiredAction() {
  /** @type {JobResult | undefined} */
  let result;
  for (let attempt = 0; attempt < CANCEL_TRIES; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => window.setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    result = await uiJobs.run(() => request('POST', '/cancel-attempt', {}));
    if (result.ok) break;
  }
  if (result?.ok) {
    if (result.state) applyState(result.state);
    // The buyer paid before the cancel landed: go on to the confirmation, never offer to try again.
    if (result.next === 'done' || result.next === 'bank_processing') {
      await advance(result.next, undefined);
      return;
    }
    await refreshRegions();
    await mountPayment();
    messageNode()?.setAttribute('data-code', 'payment_action_expired');
    setPaymentState('declined', { message: declineText('payment_action_expired') });
    return;
  }
  // The attempt could not be closed after a few tries. Stop instead of looping: the buyer sees why, and
  // Pay another way tries the cancel again when they choose. Continue is hidden: the action is past its expiry.
  showIncomplete('action', { continueUsable: false });
  showMessage(`${declineText('payment_action_expired')} ${msg('generic_error')}`, true);
}

/**
 * True when the answer does not tell us the outcome: a lost response, a server
 * still working, or an idempotent job already in progress.
 * @param {JobResult} result
 */
function isUncertain(result) {
  const code = result.error?.code ?? '';
  return Boolean(result.transport) || result.error?.kind === 'unknown_outcome' || code === 'IDEMPOTENCY_KEY_IN_PROGRESS' || code === 'PAYMENT_ATTEMPT_STILL_PROCESSING';
}

/**
 * The one recovery loop for a payment whose outcome is not known yet.
 *
 * `resume` means the app holds an unresolved payment request (even with no
 * attempt yet) or Flint exposes a resumable attempt. The loop then sends
 * `POST /resume` with an empty body. The app replays its saved original request
 * and key. This page never builds a new credential or approval for recovery, so
 * a retry cannot create a second charge.
 *
 * `wait` means a known open attempt that nothing can resume. The loop reads it
 * with `GET /attempt`, which never changes anything.
 *
 * Both are bounded: at most MAX_RESUME_POSTS resume requests and POLL_LIMIT_MS
 * of waiting per run, with backoff between steps. When the budget runs out the
 * buyer sees "still confirming" and a Check again button. Check again starts a
 * new bounded run. There is no direct resume -> resume recursion.
 *
 * @param {'resume' | 'read'} first
 */
async function recoverOutcome(first) {
  const generation = ++app.generation;
  const check = $('[data-check-again]');
  check?.setAttribute('hidden', '');
  const started = Date.now();
  let delay = POLL_START_MS;
  let posts = 0;
  /** @type {'resume' | 'read'} */
  let step = first;
  while (generation === app.generation) {
    /** @type {JobResult} */
    let result;
    if (step === 'resume') {
      posts += 1;
      setPaymentState('resuming', { message: '' });
      result = await request('POST', '/resume', {});
    } else {
      setPaymentState('waiting', { message: '' });
      result = await request('GET', '/attempt');
    }
    if (generation !== app.generation) return;
    if (result.ok) {
      if (result.state) applyState(result.state);
      const next = result.next ?? 'wait';
      if (next !== 'resume' && next !== 'wait') {
        await advance(next, result.client_action);
        return;
      }
      step = next === 'resume' ? 'resume' : 'read';
    } else if (!isUncertain(result)) {
      await handlePayError(result);
      return;
    }
    const spent = Date.now() - started >= POLL_LIMIT_MS;
    // A resume that keeps answering resume will not change by reading, so stop sending after the cap.
    const capped = step === 'resume' && posts >= MAX_RESUME_POSTS;
    if (spent || capped) {
      setPaymentState('waiting', { message: msg('still_confirming'), focus: false });
      check?.removeAttribute('hidden');
      announce(msg('still_confirming'));
      return;
    }
    await new Promise((resolve) => window.setTimeout(resolve, delay));
    delay = Math.min(POLL_MAX_MS, Math.round(delay * 1.5));
  }
}

/** Starts a bounded run from what the app last said should happen next. */
function checkAgain() {
  return recoverOutcome(app.state.next === 'resume' ? 'resume' : 'read');
}

async function recover() {
  await recoverOutcome('read');
}

// ----- Affirm incomplete -----

async function continueAffirm() {
  const read = await request('GET', '/attempt');
  if (!read.ok) {
    showMessage(errorText(read.error), true);
    return;
  }
  if (read.state) applyState(read.state);
  if (read.next === 'authenticate') {
    app.handledActions.clear();
    await authenticate(read.client_action);
  } else {
    await advance(read.next ?? 'wait', read.client_action);
  }
}

async function cancelAttemptAndPayAnotherWay() {
  const result = await uiJobs.run(() => request('POST', '/cancel-attempt', {}));
  if (!result.ok) {
    showMessage(errorText(result.error), true);
    return;
  }
  if (result.state) applyState(result.state);
  // The buyer paid before the cancel landed: go on to the confirmation, never back to the form.
  if (result.next === 'done' || result.next === 'bank_processing') {
    await advance(result.next, undefined);
    return;
  }
  app.excludeAffirm = false;
  await refreshRegions();
  await mountPayment();
  setPaymentState('ready', { message: '', focus: false });
  focusElement(document.getElementById('payment-title'));
}

// ----- Boot -----

function wireStatic() {
  const form = payForm();
  form?.addEventListener('submit', onPay);
  affirmCountrySelect()?.addEventListener('change', refreshPayControls);
  const postal = affirmPostalInput();
  postal?.addEventListener('input', () => {
    const typed = postal.value.trim();
    if (!typed || US_POSTAL_CODE.test(typed)) postal.removeAttribute('aria-invalid');
    refreshPayControls();
  });
  postal?.addEventListener('change', refreshPayControls);
  postal?.addEventListener('blur', () => {
    const typed = postal.value.trim();
    if (typed && !US_POSTAL_CODE.test(typed)) postal.setAttribute('aria-invalid', 'true');
  });
  document.addEventListener('submit', onJobSubmit);
  // A page restored from the back-forward cache after the redirect would still say it is taking the buyer
  // away. Read the payment again as a fresh load does: a url action waits for Continue or Pay another way.
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted || !app.redirecting) return;
    app.redirecting = false;
    app.handledActions.clear();
    void authenticate(undefined, { onLoad: true });
  });
  wireGiftChallenge();
  const card = $('#save-card');
  card?.addEventListener('change', async () => {
    if (card instanceof HTMLInputElement) {
      $('[data-save-phone]')?.toggleAttribute('hidden', !card.checked);
      refreshPayControls();
      await app.flow?.setSaving(card.checked);
    }
  });
  $('[data-check-again]')?.addEventListener('click', () => void checkAgain());
  $('[data-affirm-continue]')?.addEventListener('click', () => void continueAffirm());
  const dialog = document.getElementById('affirm-dialog');
  const another = $('[data-pay-another-way]');
  if (dialog instanceof HTMLDialogElement && another instanceof HTMLElement) {
    another.addEventListener('click', () => dialog.showModal());
    dialog.addEventListener('close', () => {
      if (dialog.returnValue === 'confirm') void cancelAttemptAndPayAnotherWay();
      else another.focus();
    });
  } else {
    another?.addEventListener('click', () => void cancelAttemptAndPayAnotherWay());
  }
  const panel = $('[data-summary]');
  if (panel instanceof HTMLDetailsElement) {
    panel.addEventListener('toggle', () => {
      if (!window.matchMedia('(min-width: 1024px)').matches) panel.toggleAttribute('data-user-open', panel.open);
    });
  }
  window.matchMedia('(min-width: 1024px)').addEventListener('change', syncSummaryPanel);
}

async function start() {
  root.setAttribute('data-js', 'ready');
  syncSummaryPanel();
  wireStatic();
  wireRegions();
  void uiJobs.run(() => request('POST', '/timezone', { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
  const resting = logic.derivePaymentState(app.state);
  switch (resting) {
    case 'ready':
    case 'declined':
    case 'pay_remaining': {
      if (resting === 'declined') messageNode()?.setAttribute('data-code', logic.declineCode(app.state) ?? '');
      await mountPayment();
      if (!needsProcessor()) setPaymentState(resting);
      else if (resting === 'declined' && (app.paymentState === 'loading' || app.paymentState === 'declined')) restoreDeclineMessage();
      else if (app.paymentState === 'loading') setPaymentState(resting);
      else if (resting !== 'ready' && app.paymentState === 'ready') setPaymentState(resting, { focus: false, message: resting === 'declined' ? declineText(logic.declineMessageCode(app.state)) : $('#payment-message')?.textContent ?? '' });
      break;
    }
    case 'authenticating':
      await authenticate(undefined, { onLoad: true });
      break;
    case 'resuming':
      // The app holds an unresolved payment request, possibly with no attempt yet. No form work is needed.
      await recoverOutcome('resume');
      break;
    case 'waiting':
      await recoverOutcome('read');
      break;
    case 'bank_processing':
      setPaymentState('bank_processing');
      window.location.assign(`/checkout/${encodeURIComponent(REF)}/complete`);
      break;
    case 'affirm_incomplete':
      await mountPayment();
      setPaymentState('affirm_incomplete', { message: msg('affirm_incomplete'), focus: false });
      break;
    case 'recovery':
      setPaymentState('recovery', { message: msg('finishing_payment'), focus: false });
      await recover();
      break;
    case 'succeeded':
      window.location.assign(`/checkout/${encodeURIComponent(REF)}/complete`);
      break;
    default:
      setPaymentState(resting);
  }
  maybeAutoRequote();
  if (app.state.order.customer_id && resting !== 'expired') void loadSavedMethods();
  restoreBillingFocus();
}

/** Puts focus on the billing heading once after the reload that follows the first saved address. */
function restoreBillingFocus() {
  let wanted = null;
  try {
    wanted = sessionStorage.getItem(BILLING_FOCUS_KEY);
    sessionStorage.removeItem(BILLING_FOCUS_KEY);
  } catch { /* nothing to restore */ }
  if (wanted !== REF) return;
  const heading = $('#billing-title');
  if (heading instanceof HTMLElement) focusElement(heading);
}

start();
