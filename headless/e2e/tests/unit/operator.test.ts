import {errors} from '@flintpay/node';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client,SdkError } from '@flintpay/node';
import type { CheckoutSession, CreateCheckoutSessionRequestInput, CreateInvoiceRequestInput, CreateOrderRequestInput, CreateSubscriptionPlanRequestInput, Invoice, InvoicePaymentPolicy, Order, UpdateSubscriptionRequestInput } from '@flintpay/node';
import { Ledger } from '../../support/ledger.ts';
import { Operator, operations } from '../../support/operator.ts';
import type { VerifiedClients } from '../../support/sdk.ts';
import type { Fixtures, PlanStep } from '../../support/fixtures.ts';

const run = '20000101T000000Z-00000000';
const config = { pins: { A: { merchantId: 'mer_PLACEHOLDER', sandboxId: 'test_PLACEHOLDER_A' }, B: { merchantId: 'mer_PLACEHOLDER', sandboxId: 'test_PLACEHOLDER_B' } } };
async function setup(fn: (ledger: Ledger, dir: string) => Promise<void>) { const dir = await mkdtemp(join(tmpdir(), 'headless-operator-unit-')); try { await fn(new Ledger(join(dir, 'ledger.json'), run), dir); } finally { await rm(dir, { recursive: true, force: true }); } }
test('every operator method exists in the exact published SDK', () => {
  const client = new Client({ baseUrl: 'https://api.staging.withflintpay.com', apiKey: 'flint_test_PLACEHOLDER' });
  for (const operation of Object.keys(operations)) { const [resource, method] = operation.split('.'); assert.equal(typeof (client as any)[resource]?.[`${method}`], 'function', operation); }
});

test('invoice fixture creates a taxed order before drafting and replays interrupted issue through the published SDK', async () => setup(async (ledger, dir) => {
  const zero = { amount: '0' as const, currency: 'USD' }, subtotal = { amount: '12000' as const, currency: 'USD' }, tax = { amount: '1065' as const, currency: 'USD' }, total = { amount: '13065' as const, currency: 'USD' };
  const order: Order = {has_unshipped_quantity:false,is_on_payment_terms:false,loyalty:null,placed_on_account_at:null,active_payment_review_id:null,client_reference:null,created_at:'2000-01-01T00:00:00Z',custom_field_answers:[],deferred_promotions:[],invoice_id:null,merchant_id:'mer_UNIT_FAKE',paid_at:null,prepayment_order_id:null,subscription_delivery_number:null,supported_actions:[],updated_at:'2000-01-01T00:00:00Z',
    version: 1, charges: [], checkout_session_ids: [], discounts: [], fulfillments: [], gift_card_settlements: [], gift_card_tender_enabled: true, gift_cards: [], governing_delivery_selection_id: null, payment_intent_ids: [], refund_ids: [], return_credit_settlements: [], tips: [], order_id: 'ord_UNIT_FAKE',  status: 'open', payment_status: 'unpaid', refund_status: 'none',
    line_items: [{digital_delivery_url:null,license_key_quantity:0,refundable:{quantity:0,subtotal_money:{amount:'0',currency:'USD'},discount_money:{amount:'0',currency:'USD'},tax_money:{amount:'0',currency:'USD'},total_money:{amount:'0',currency:'USD'}},backordered_quantity:0,expected_ship_date:null,order_edit_id:null,order_id:'ord_UNIT_FAKE',payment_link_line_item_key:null,product_type:'service',release_date:null,removed_quantity:0,type:'custom', order_line_item_id: 'oli_UNIT_FAKE', name: 'Acceptance service', quantity: 1, categories: [], bundle_components: [], inventory_snapshot: null, modifiers: [], purchased_gift_cards: [], selected_options: [], refunded_quantity: 0, unit_price_money: subtotal, base_subtotal_money: subtotal, subtotal_money: subtotal, tax_money: tax, total_money: total, discount_money: zero, modifier_total_money: zero, refunded_money: zero }],
    pricing_amounts: { additive_tax_money: zero, inclusive_tax_money: zero, charge_money: zero, discount_money: zero, requested_tip_money: zero, subtotal_money: subtotal, tax_money: tax, total_money: total },
    settlement_amounts: {dispute_lost_money:{amount:'0',currency:'USD'},disputed_money:{amount:'0',currency:'USD'},overpaid_money:{amount:'0',currency:'USD'},released_money:{amount:'0',currency:'USD'},removed_money:{amount:'0',currency:'USD'}, written_off_money: zero,  outstanding_money: total, paid_money: zero,  net_collected_money: zero, refunded_money: zero, settled_tip_money: zero },
    tax: { enabled: true, mode: 'automatic', status: 'calculated',  },
  };
  const invoice: Invoice = {idempotency_key:null,placing_checkout_session_id:null,settlement_amounts:{credited_money:zero,currently_due_money:zero,late_fee_money:zero,net_collected_money:{amount:'0',currency:'USD'},outstanding_money:total,paid_money:zero,refunded_money:zero,written_off_money:zero},pricing_amounts:{subtotal_money:total,total_money:total,discount_money:{amount:'0',currency:'USD'},charge_money:{amount:'0',currency:'USD'},requested_tip_money:{amount:'0',currency:'USD'},tax_money:{amount:'0',currency:'USD'},additive_tax_money:{amount:'0',currency:'USD'},inclusive_tax_money:{amount:'0',currency:'USD'}},created_at:'2000-01-01T00:00:00Z',updated_at:'2000-01-01T00:00:00Z',supported_actions:[], cc_emails: [], collection: { mode: 'buyer_initiated', payment_policy: { enabled_payment_options: ['card'] } }, external_reference_id: null, footer: null, memo: null,  payment_due: { type: 'date', due_date: '2000-01-15' }, po_number: null, recipient_email: null, reference: null, schedule_entries: [], scheduled_issue_at: null, service_date: null, subscription_id: null,   invoice_id: 'inv_UNIT_FAKE', order_id: order.order_id, merchant_id: config.pins.A.merchantId, status: 'draft', version: 1, collection_block_status: 'none',      refund_status: 'none', is_overdue: false, late_fees: [], reminders_paused: false };
  const orderInput: CreateOrderRequestInput = {
    customer_id: 'cus_UNIT_FAKE', line_items: [{ type: 'custom', name: 'Acceptance service', quantity: 1, unit_price_money: subtotal, fulfillment: { requirement: 'none' }, tax: { taxable: true } }],
    tax: { enabled: true, location: { address_source: 'provided', address_type: 'billing_address', address: { line1: '11 Wall Street', city: 'New York', state: 'NY', postal_code: '10005', country: 'US' } } }, metadata: { e2e_run: run },
  };
  const invoiceInput: CreateInvoiceRequestInput = { type: 'order',
    order_id: order.order_id, collection: { mode: 'buyer_initiated', payment_policy: { enabled_payment_options: ['card'] } },
    payment_due: { type: 'date', due_date: '2000-01-15' }, recipient_email: 'buyer@example.invalid', metadata: { e2e_run: run },
  };
  const calls: { method: string; path: string; key: string | null; body: unknown }[] = [];
  let orderCreated = false, invoiceCreated = false, issueResponseLost = false;
  const client = new Client({ baseUrl: 'https://api.staging.withflintpay.com', apiKey: 'flint_test_PLACEHOLDER', maxAttempts: 1, transport: async (input, init) => {
    const path = new URL(String(input)).pathname, method = init!.method!, body = JSON.parse(String(init!.body)), key = new Headers(init!.headers).get('Idempotency-Key');
    calls.push({ method, path, key, body });
    const response = (data: Order | Invoice) => Response.json({ request_id: 'req_UNIT_FAKE', data }, { headers: { 'X-Request-Id': 'req_UNIT_FAKE' } });
    if (method === 'POST' && path === '/v1/orders') {
      assert.deepEqual(body, { ...orderInput, line_items: [{ ...orderInput.line_items[0], quantity: 1, unit_price_money: { amount: 12000, currency: 'USD' } }] });
      assert.equal(orderCreated, false); orderCreated = true;
      return response(order);
    }
    if (method === 'POST' && path === '/v1/invoices') {
      assert.deepEqual(body, invoiceInput); assert.equal(orderCreated, true); assert.equal(invoiceCreated, false); invoiceCreated = true;
      assert.ok(ledger.state.resources.some(r => r.resource === order.order_id && r.type === 'order' && r.sandbox === 'A' && r.owned));
      return response(invoice);
    }
    if (method === 'PATCH' && path === `/v1/orders/${order.order_id}`) {
      assert.equal(invoiceCreated, true);
      return Response.json({ request_id: 'req_UNIT_FAKE', error: { type: 'conflict', code: 'INVOICE_LOCKED_ORDER_FINANCIALS', message: 'Financial fields cannot be changed while an active invoice owns collection. Void the invoice first.' } }, { status: 409 });
    }
    assert.equal(method, 'POST'); assert.equal(path, `/v1/invoices/${invoice.invoice_id}/issue`); assert.deepEqual(body, { delivery_mode: 'email' });
    assert.equal(invoiceCreated, true);
    if (!issueResponseLost) { issueResponseLost = true; throw new TypeError('Unit fixture lost the issue response'); }
    return response({ ...invoice, status: 'open', version: 2 });
  } });
  const clients = { config, writable: async () => client } as unknown as VerifiedClients;
  await assert.rejects(() => new Operator(clients, ledger, {} as Fixtures).issueInvoice('acceptance-invoice', 'cus_UNIT_FAKE', 'buyer@example.invalid'), error => {
    assert.ok(error instanceof SdkError); assert.equal(issueResponseLost, true, JSON.stringify(calls)); return true;
  });
  assert.equal(ledger.state.actions['A:acceptance-invoice-issue'].phase, 'unknown');
  const loaded = new Ledger(join(dir, 'ledger.json'), run); await loaded.load();
  const resumed = new Operator(clients, loaded, {} as Fixtures);
  assert.deepEqual(await resumed.issueInvoice('acceptance-invoice', 'cus_UNIT_FAKE', 'buyer@example.invalid'), invoice);
  assert.deepEqual(await resumed.issueInvoice('acceptance-invoice', 'cus_UNIT_FAKE', 'buyer@example.invalid'), invoice);
  assert.deepEqual(calls.map(c => c.path), ['/v1/orders', '/v1/invoices', `/v1/invoices/${invoice.invoice_id}/issue`, `/v1/invoices/${invoice.invoice_id}/issue`]);
  assert.ok(calls.every(c => c.key)); assert.equal(new Set(calls.map(c => c.key)).size, 3); assert.deepEqual(calls[2], calls[3]);
  assert.deepEqual(Object.values(loaded.state.actions).map(a => [a.operation, a.phase]), [['orders.create', 'known'], ['invoices.create', 'known'], ['invoices.issue', 'known']]);
  assert.deepEqual(loaded.state.resources.map(r => [r.type, r.resource, r.cleanup]), [['order', order.order_id, 'review'], ['order_line_item', 'oli_UNIT_FAKE', 'review'], ['invoice', invoice.invoice_id, 'invoice']]);
  assert.equal(loaded.state.resources.filter(r => r.type === 'order').length, 1);
  await assert.rejects(() => resumed.issueInvoice('acceptance-invoice', 'cus_CHANGED', 'buyer@example.invalid'), { code: 'IDEMPOTENCY_REQUEST_CHANGED' });
  assert.equal(calls.length, 4);
  // A draft already owns collection. The retired create-then-update sequence must be rejected.
  await assert.rejects(() => client.orders.update(order.order_id, { tax: orderInput.tax }), { code: 'INVOICE_LOCKED_ORDER_FINANCIALS' });
  assert.equal('orders.update' in operations, false);
}));

test('invoice fixtures use card by default and request only the explicit provider policy', async t => {
  type Options = NonNullable<NonNullable<CreateInvoiceRequestInput['collection']>['payment_policy']>['enabled_payment_options'];
  const cases: { name: string; options?: Options; expected: Options; merchantOptions: Options }[] = [
    { name: 'card works without ACH enabled', expected: ['card'], merchantOptions: ['card', 'apple_pay', 'google_pay', 'affirm'] },
    { name: 'Affirm does not request ACH', options: ['card', 'affirm'], expected: ['card', 'affirm'], merchantOptions: ['card', 'affirm'] },
    { name: 'ACH does not request Affirm', options: ['card', 'ach_debit'], expected: ['card', 'ach_debit'], merchantOptions: ['card', 'ach_debit'] },
  ];
  for (const item of cases) await t.test(item.name, async () => setup(async ledger => {
    const zero = { amount: '0' as const, currency: 'USD' }, total = { amount: '12000' as const, currency: 'USD' };
    const order: Order = {has_unshipped_quantity:false,is_on_payment_terms:false,loyalty:null,placed_on_account_at:null,active_payment_review_id:null,client_reference:null,created_at:'2000-01-01T00:00:00Z',custom_field_answers:[],deferred_promotions:[],invoice_id:null,merchant_id:'mer_UNIT_FAKE',paid_at:null,prepayment_order_id:null,subscription_delivery_number:null,supported_actions:[],updated_at:'2000-01-01T00:00:00Z',
      version: 1, charges: [], checkout_session_ids: [], discounts: [], fulfillments: [], gift_card_settlements: [], gift_card_tender_enabled: true, gift_cards: [], governing_delivery_selection_id: null, payment_intent_ids: [], refund_ids: [], return_credit_settlements: [], tips: [], order_id: 'ord_UNIT_FAKE',  status: 'open', payment_status: 'unpaid', refund_status: 'none', line_items: [],
      pricing_amounts: { additive_tax_money: zero, inclusive_tax_money: zero, charge_money: zero, discount_money: zero, requested_tip_money: zero, subtotal_money: total, tax_money: zero, total_money: total },
      settlement_amounts: {dispute_lost_money:{amount:'0',currency:'USD'},disputed_money:{amount:'0',currency:'USD'},overpaid_money:{amount:'0',currency:'USD'},released_money:{amount:'0',currency:'USD'},removed_money:{amount:'0',currency:'USD'}, written_off_money: zero,  outstanding_money: total, paid_money: zero,  net_collected_money: zero, refunded_money: zero, settled_tip_money: zero },
      tax: { enabled: true, mode: 'automatic', status: 'calculated',  },
    };
    const invoiceFixture: Invoice = {idempotency_key:null,placing_checkout_session_id:null,settlement_amounts:{credited_money:zero,currently_due_money:zero,late_fee_money:zero,net_collected_money:{amount:'0',currency:'USD'},outstanding_money:total,paid_money:zero,refunded_money:zero,written_off_money:zero},pricing_amounts:{subtotal_money:total,total_money:total,discount_money:{amount:'0',currency:'USD'},charge_money:{amount:'0',currency:'USD'},requested_tip_money:{amount:'0',currency:'USD'},tax_money:{amount:'0',currency:'USD'},additive_tax_money:{amount:'0',currency:'USD'},inclusive_tax_money:{amount:'0',currency:'USD'}},created_at:'2000-01-01T00:00:00Z',updated_at:'2000-01-01T00:00:00Z',supported_actions:[], cc_emails: [], collection: { mode: 'buyer_initiated', payment_policy: { enabled_payment_options: ['card'] } }, external_reference_id: null, footer: null, memo: null,  payment_due: { type: 'date', due_date: '2000-01-15' }, po_number: null, recipient_email: null, reference: null, schedule_entries: [], scheduled_issue_at: null, service_date: null, subscription_id: null,   invoice_id: 'inv_UNIT_FAKE', order_id: order.order_id, merchant_id: config.pins.A.merchantId, status: 'draft', version: 1, collection_block_status: 'none',      refund_status: 'none', is_overdue: false, late_fees: [], reminders_paused: false };
    let policy: InvoicePaymentPolicy | undefined;
    const client = new Client({ baseUrl: 'https://api.staging.withflintpay.com', apiKey: 'flint_test_PLACEHOLDER', maxAttempts: 1, transport: async (input, init) => {
      const path = new URL(String(input)).pathname, body = JSON.parse(String(init!.body));
      assert.equal(init!.method, 'POST');
      assert.ok(new Headers(init!.headers).get('Idempotency-Key'));
      if (path === '/v1/orders') {
        if (item.options?.includes('ach_debit')) assert.deepEqual(body.line_items, [{ type: 'variant', variant_id: 'var_UNIT_SERVICE', quantity: 1 }]);
        return Response.json({ request_id: 'req_UNIT_FAKE', data: order });
      }
      if (path === '/v1/invoices') {
        policy = body.collection.payment_policy;
        assert.deepEqual(policy?.enabled_payment_options, item.expected);
        assert.ok(policy?.enabled_payment_options.every(option => item.merchantOptions.includes(option)), 'invoice options must be enabled for merchant checkout');
        return Response.json({ request_id: 'req_UNIT_FAKE', data: { ...invoiceFixture, collection: { mode: 'buyer_initiated', payment_policy: policy } } });
      }
      assert.equal(path, '/v1/invoices/inv_UNIT_FAKE/issue');
      return Response.json({ request_id: 'req_UNIT_FAKE', data: { ...invoiceFixture, status: 'open', collection: { mode: 'buyer_initiated', payment_policy: policy } } });
    } });
    const clients = { config, writable: async () => client } as unknown as VerifiedClients;
    const fixtures = { products: { 'brewing-class': { variantId: 'var_UNIT_SERVICE' } } } as unknown as Fixtures;
    const invoice = await new Operator(clients, ledger, fixtures).issueInvoice('policy-invoice', 'cus_UNIT_FAKE', 'buyer@example.invalid', item.options);
    assert.deepEqual(invoice.collection.payment_policy.enabled_payment_options, item.expected);
    assert.deepEqual(Object.values(ledger.state.actions).map(action => action.operation), ['orders.create', 'invoices.create', 'invoices.issue']);
  }));
});

test('invoice draft refuses absent, unowned or foreign-sandbox source orders before SDK calls', async () => setup(async ledger => {
  let calls = 0;
  const clients = { config, writable: async () => ({ invoices: { create: async () => { calls++; } } }) } as unknown as VerifiedClients;
  const operator = new Operator(clients, ledger, {} as Fixtures);
  const input: CreateInvoiceRequestInput = { type: 'order', order_id: 'ord_UNIT_FAKE' };
  const step: PlanStep = { name: 'invoice-draft', sandbox: 'A', operation: 'invoices.create', args: [input], creates: [{ path: 'invoice_id', type: 'invoice', cleanup: 'invoice', reviewAt: '2000-02-01T00:00:00Z' }], purpose: 'unit-invoice' };
  await assert.rejects(() => operator.execute(step), { code: 'RUN_RESOURCE_AUTHORITY_REQUIRED' });
  for (const ownership of [{ sandbox: 'A' as const, owned: false }, { sandbox: 'B' as const, owned: true }]) {
    await ledger.record({ resource: 'ord_UNIT_FAKE', type: 'order', mode: 'test', merchant: 'mer_PLACEHOLDER', sandboxId: config.pins[ownership.sandbox].sandboxId, createdBy: run, purpose: 'unit-invoice', cleanup: 'review', owner: 'unit', reviewAt: '2000-02-01T00:00:00Z', ...ownership });
    await assert.rejects(() => operator.execute(step), { code: 'RUN_RESOURCE_AUTHORITY_REQUIRED' });
  }
  assert.equal(calls, 0); assert.deepEqual(ledger.state.actions, {});
}));

test('quick-pay invoice drafts still require tracking their newly created orders', () => {
  const operator = new Operator({ config } as unknown as VerifiedClients, new Ledger('/unused', run), {} as Fixtures);
  const input: CreateInvoiceRequestInput = { type: 'quick_pay', quick_pay: { line_items: [{ type: 'custom', name: 'Service', quantity: 1, unit_price_money: { amount: '12000' as const, currency: 'USD' }, fulfillment: { requirement: 'none' }, tax: { taxable: true } }] } };
  const step: PlanStep = { name: 'quick-invoice', sandbox: 'A', operation: 'invoices.create', args: [input], creates: [{ path: 'invoice_id', type: 'invoice', cleanup: 'invoice', reviewAt: '2000-02-01T00:00:00Z' }], purpose: 'unit-invoice' };
  assert.throws(() => operator.validate(step), { code: 'ALL_CREATED_RESOURCES_MUST_BE_TRACKED' });
  operator.validate({ ...step, creates: [...step.creates, { path: 'order_id', type: 'order', cleanup: 'review', reviewAt: '2000-02-01T00:00:00Z' }] });
});

function subscriptionPlanStep(quantity: unknown = 1): PlanStep {
  return { name: 'numeric-plan', sandbox: 'A', operation: 'subscriptionPlans.create', args: [{
    name: 'Unit subscription', billing_interval: 'monthly', billing_interval_count: 1, currency: 'USD',
    line_items: [{ type: 'variant', variant_id: 'var_UNIT_FAKE', quantity, modifiers: [{ type: 'catalog', modifier_id: 'mod_UNIT_FAKE', quantity: 1 }] }],
  }], creates: [{ path: 'subscription_plan_id', type: 'plan', cleanup: 'review', reviewAt: '2000-02-01T00:00:00Z' }], purpose: 'unit-plan' };
}
const subscriptionUpdate: UpdateSubscriptionRequestInput = { metadata: { e2e_run: run }, expected_version: 1 };
const subscriptionCheckout: CreateCheckoutSessionRequestInput = { type: 'subscription_plan', subscription_plan_id: 'plan_UNIT_FAKE', subscription_terms: { billing_interval: 'monthly', billing_interval_count: 2 } };
function subscriptionUpdateStep(body: unknown = subscriptionUpdate): PlanStep {
  return { name: 'numeric-update', sandbox: 'A', operation: 'subscriptions.update', args: ['sub_UNIT_FAKE', body], creates: [], purpose: 'unit-update' };
}
function subscriptionCheckoutStep(body: unknown = subscriptionCheckout): PlanStep {
  return { name: 'numeric-checkout', sandbox: 'A', operation: 'checkoutSessions.create', args: [body], creates: [{ path: 'checkout_session.checkout_session_id', type: 'checkout_session', cleanup: 'checkout_session', reviewAt: '2000-02-01T00:00:00Z' }], purpose: 'unit-checkout' };
}
async function ownSubscription(ledger: Ledger) {
  await ledger.record({ resource: 'sub_UNIT_FAKE', type: 'subscription', mode: 'test', sandbox: 'A', merchant: 'mer_PLACEHOLDER', sandboxId: 'test_PLACEHOLDER_A', createdBy: run, purpose: 'unit', cleanup: 'subscription', owner: 'unit', reviewAt: '2000-02-01T00:00:00Z', owned: true });
}
test('subscription plan numeric line quantity executes through applyPlan and the durable ledger', async () => setup(async (ledger, dir) => {
  const input: CreateSubscriptionPlanRequestInput = {
    name: 'Unit subscription', billing_interval: 'monthly', billing_interval_count: 1, currency: 'USD',
    line_items: [{ type: 'variant', variant_id: 'var_UNIT_FAKE', quantity: 1, modifiers: [{ type: 'catalog', modifier_id: 'mod_UNIT_FAKE', quantity: 1 }] }],
  };
  const step = { ...subscriptionPlanStep(), args: [input] };
  let calls = 0;
  const fake = { subscriptionPlans: { create: async (body: CreateSubscriptionPlanRequestInput, options: { idempotencyKey: string }) => {
    calls++; assert.deepEqual(body, input);
    const durable = new Ledger(join(dir, 'ledger.json'), run); await durable.load();
    assert.equal(durable.state.actions['A:numeric-plan'].phase, 'unknown');
    assert.deepEqual(durable.state.actions['A:numeric-plan'].args, [input]);
    assert.equal(durable.state.actions['A:numeric-plan'].key, options.idempotencyKey);
    return Object.defineProperty({ type: 'subscription_plan', subscription_plan_id: 'plan_UNIT_FAKE' },'lastResponse',{value:{ requestId: 'req_UNIT_FAKE' },configurable:true});
  } } };
  const clients = { config, writable: async () => fake } as unknown as VerifiedClients;
  const operator = new Operator(clients, ledger, {} as Fixtures);
  operator.validate(step); assert.equal(calls, 0);
  await operator.applyPlan([step]); assert.equal(calls, 1);
  const loaded = new Ledger(join(dir, 'ledger.json'), run); await loaded.load();
  const resumed = new Operator(clients, loaded, {} as Fixtures);
  assert.deepEqual(await resumed.execute(step), { data: { type: 'subscription_plan', subscription_plan_id: 'plan_UNIT_FAKE' }, requestId: 'req_UNIT_FAKE' });
  assert.equal(calls, 1); assert.equal(loaded.state.actions['A:numeric-plan'].phase, 'known');
  assert.equal(loaded.state.resources.length, 1);
  assert.equal(loaded.state.resources[0].resource, 'plan_UNIT_FAKE');
  assert.equal(loaded.state.resources[0].type, 'plan'); assert.equal(loaded.state.resources[0].owned, true);
  assert.equal(loaded.state.resources[0].creationRequestId, 'req_UNIT_FAKE');
  await assert.rejects(() => resumed.execute(subscriptionPlanStep(2)), { code: 'IDEMPOTENCY_REQUEST_CHANGED' });
  assert.equal(calls, 1);
}));
test('subscription update retains exact version and run-owned authority through execute', async () => setup(async (ledger, dir) => {
  const input = subscriptionUpdate, step = subscriptionUpdateStep();
  let calls = 0;
  const fake = { subscriptions: { update: async (id: string, body: UpdateSubscriptionRequestInput, options: { idempotencyKey: string }) => {
    calls++; assert.equal(id, 'sub_UNIT_FAKE'); assert.deepEqual(body, input);
    const durable = new Ledger(join(dir, 'ledger.json'), run); await durable.load();
    assert.equal(durable.state.actions['A:numeric-update'].phase, 'unknown');
    assert.deepEqual(durable.state.actions['A:numeric-update'].args, [id, input]);
    assert.equal(durable.state.actions['A:numeric-update'].key, options.idempotencyKey);
    return Object.defineProperty({ subscription_id: id, metadata: body.metadata, version: 2 },'lastResponse',{value:{},configurable:true});
  } } };
  const clients = { config, writable: async () => fake } as unknown as VerifiedClients;
  const operator = new Operator(clients, ledger, {} as Fixtures);
  await assert.rejects(() => operator.execute(step), { code: 'RUN_RESOURCE_AUTHORITY_REQUIRED' });
  assert.equal(calls, 0); assert.deepEqual(ledger.state.actions, {});
  await ownSubscription(ledger); operator.validate(step);
  await operator.execute(step);
  const loaded = new Ledger(join(dir, 'ledger.json'), run); await loaded.load();
  await new Operator(clients, loaded, {} as Fixtures).execute(step);
  assert.equal(calls, 1); assert.equal(loaded.state.actions['A:numeric-update'].phase, 'known');
  assert.deepEqual(loaded.state.actions['A:numeric-update'].args, ['sub_UNIT_FAKE', input]);
}));
test('subscription checkout restart replays the same key and terms to recover its redacted session ID', async () => setup(async (ledger, dir) => {
  const input = subscriptionCheckout, step = subscriptionCheckoutStep();
  let calls = 0; const keys: string[] = [];
  const fake = { checkoutSessions: { create: async (body: CreateCheckoutSessionRequestInput, options: { idempotencyKey: string }) => {
    calls++; keys.push(options.idempotencyKey); assert.deepEqual(body, input);
    const durable = new Ledger(join(dir, 'ledger.json'), run); await durable.load();
    assert.equal(durable.state.actions['A:numeric-checkout'].phase, 'unknown');
    assert.deepEqual(durable.state.actions['A:numeric-checkout'].args, [input]);
    assert.equal(durable.state.actions['A:numeric-checkout'].key, options.idempotencyKey);
    return Object.defineProperty({ checkout_session: { checkout_session_id: 'cs_UNIT_FAKE' } },'lastResponse',{value:{},configurable:true});
  } } };
  const clients = { config, writable: async () => fake } as unknown as VerifiedClients;
  const operator = new Operator(clients, ledger, {} as Fixtures);
  operator.validate(step); await operator.execute(step);
  const loaded = new Ledger(join(dir, 'ledger.json'), run); await loaded.load();
  assert.equal(loaded.state.actions['A:numeric-checkout'].responseNeedsReplay, true);
  assert.deepEqual(loaded.state.actions['A:numeric-checkout'].response, { data: { checkout_session: {} } });
  assert.deepEqual(await new Operator(clients, loaded, {} as Fixtures).execute(step), { data: { checkout_session: { checkout_session_id: 'cs_UNIT_FAKE' } }, requestId: undefined });
  assert.equal(calls, 2); assert.equal(keys[0], keys[1]); assert.equal(loaded.state.actions['A:numeric-checkout'].phase, 'known');
  assert.equal(loaded.state.resources.length, 1);
  assert.equal(loaded.state.resources[0].resource, 'cs_UNIT_FAKE');
  assert.equal(loaded.state.resources[0].type, 'checkout_session'); assert.equal(loaded.state.resources[0].owned, true);
}));
test('a plan line quantity obeys its published bound and rejects invalid values before journaling or SDK calls', async () => setup(async ledger => {
  let calls = 0;
  const operator = new Operator({ config, writable: async () => { calls++; return {}; } } as unknown as VerifiedClients, ledger, {} as Fixtures);
  for (const quantity of [1, 9999]) operator.validate(subscriptionPlanStep(quantity));
  const omitted = subscriptionPlanStep();
  delete omitted.args[0].line_items[0].quantity;
  operator.validate(omitted);
  for (const quantity of ['1', '9999', 0, -1, 1.5, 10000, 2 ** 31 - 1, 2 ** 31, -(2 ** 31) - 1, NaN, Infinity, null, true]) {
    await assert.rejects(() => operator.execute(subscriptionPlanStep(quantity)), { code: 'EXACT_FIXTURE_INTEGER_REQUIRED' });
  }
  assert.equal(calls, 0); assert.deepEqual(ledger.state.actions, {});
}));
test('a subscription quantity Flint no longer accepts fails the dry run before journaling or SDK calls', async () => setup(async ledger => {
  let calls = 0;
  const operator = new Operator({ config, writable: async () => { calls++; return {}; } } as unknown as VerifiedClients, ledger, {} as Fixtures);
  await ownSubscription(ledger);
  operator.validate(subscriptionUpdateStep()); operator.validate(subscriptionCheckoutStep());
  for (const quantity of [1, 100]) {
    const update = subscriptionUpdateStep({ ...subscriptionUpdate, quantity });
    const checkout = subscriptionCheckoutStep({ ...subscriptionCheckout, subscription_terms: { ...subscriptionCheckout.subscription_terms, quantity } });
    for (const step of [update, checkout]) {
      assert.throws(() => operator.validate(step), { code: 'SUBSCRIPTION_QUANTITY_REMOVED' });
      await assert.rejects(() => operator.execute(step), { code: 'SUBSCRIPTION_QUANTITY_REMOVED' });
    }
  }
  assert.equal(calls, 0); assert.deepEqual(ledger.state.actions, {});
}));
test('all SDK counters use safe integer numbers, while decimal and unsafe counters are refused',async()=>setup(async ledger=>{
  const operator=new Operator({config} as VerifiedClients,ledger,{} as Fixtures);
  const order:PlanStep={name:'numeric-order',sandbox:'A',operation:'orders.create',args:[{line_items:[{type:'custom',name:'Unit line',quantity:1,unit_price_money:{amount:'100',currency:'USD'}}]}],creates:[{path:'order_id',type:'order',cleanup:'review',reviewAt:'2000-02-01T00:00:00Z'}],purpose:'unit-order'};
  operator.validate(order);
  for(const value of ['1',1.5,Number.MAX_SAFE_INTEGER+1]){order.args[0].line_items[0].quantity=value;assert.throws(()=>operator.validate(order),{code:'EXACT_FIXTURE_INTEGER_REQUIRED'});}
}));
test('challenge registration returns the current owned session only in memory',async()=>setup(async ledger=>{
 const id='ord_CHALLENGE_PLACEHOLDER',sessionId='cs_CHALLENGE_PLACEHOLDER',origin='http://localhost:4100',url='https://checkout.staging.withflintpay.com/gift-card-challenge/gccf_fixture.token';
 await ledger.record({resource:id,type:'order',mode:'test',sandbox:'A',merchant:'mer_PLACEHOLDER',sandboxId:'test_PLACEHOLDER_A',createdBy:run,purpose:'unit',cleanup:'review',owner:'unit',reviewAt:'2000-02-01T00:00:00Z',owned:true});
 const session={checkout_session_id:sessionId,order_id:id,status:'open',recovery_mode:false,page_origin:origin,gift_card_challenge:{url}},fake={checkoutSessions:{list:async()=>({data:[session]}),get:async(value:string)=>{assert.equal(value,sessionId);return session;}}};
 const op=new Operator({config,clients:{A:fake}} as unknown as VerifiedClients,ledger,{} as Fixtures);
 assert.deepEqual(await op.challengeFor(id,origin),{url,checkoutSessionId:sessionId});assert.equal(await op.challengeUrlFor(id,origin),url);await assert.rejects(()=>op.challengeFor('ord_UNOWNED_PLACEHOLDER',origin),{code:'RUN_RESOURCE_AUTHORITY_REQUIRED'});
 assert.equal(JSON.stringify(ledger.state).includes(sessionId),false);assert.equal(JSON.stringify(ledger.state).includes(url),false);
}));
test('settings reject arbitrary preexisting authority before invoking the client', async () => setup(async ledger => {
  let called = false;
  const clients = { config, writable: async () => { called = true; return {}; } } as unknown as VerifiedClients;
  const op = new Operator(clients, ledger, { settingsAuthority: {} } as Fixtures);
  await assert.rejects(() => op.settings('A', { customer_account: { mode: 'merchant_hosted' } }), { message: 'PREEXISTING_SETTINGS_CHANGE_FORBIDDEN' }); assert.equal(called, false);
}));
test('unknown settings outcome replays the original version and restores the snapshot', async () => setup(async ledger => {
  let current: any = { version: 1, customer_account: { mode: 'flint_hosted' } }, lost = true;
  const seen: any[] = [], cache = new Map<string, any>();
  const fake = { settings: { get: async () => structuredClone(current), update: async (body: any, options: any) => {
    seen.push({ body: structuredClone(body), key: options.idempotencyKey });
    if (cache.has(options.idempotencyKey)) return cache.get(options.idempotencyKey);
    assert.equal(typeof body.expected_version, 'number'); assert.equal(body.expected_version, current.version); current = { ...body, version: current.version + 1 }; delete current.expected_version;
    const response = structuredClone(current); cache.set(options.idempotencyKey, response); if (lost) { lost = false; throw new Error('unknown'); } return response;
  } } };
  const clients = { config, writable: async () => fake } as unknown as VerifiedClients;
  const fixtures = { settingsAuthority: { A: { runOwned: true, owner: 'unit', reviewAt: '2000-02-01T00:00:00Z' } } } as Fixtures;
  const op = new Operator(clients, ledger, fixtures);
  await assert.rejects(() => op.settings('A', { customer_account: { mode: 'merchant_hosted' } }));
  await op.settings('A', { customer_account: { mode: 'merchant_hosted' } }); assert.deepEqual(seen[0], seen[1]);
  await op.cleanup(); assert.equal(current.customer_account.mode, 'flint_hosted'); ledger.assertTracked();
}));
test('concurrent settings change is preserved and teardown fails', async () => setup(async ledger => {
  let current: any = { version: 1, customer_account: { mode: 'flint_hosted' } };
  const fake = { settings: { get: async () => structuredClone(current), update: async (body: any) => { current = { ...body, version: 2 }; delete current.expected_version; return structuredClone(current); } } };
  const clients = { config, writable: async () => fake } as unknown as VerifiedClients;
  const op = new Operator(clients, ledger, { settingsAuthority: { A: { runOwned: true, owner: 'unit', reviewAt: '2000-02-01T00:00:00Z' } } } as Fixtures);
  await op.settings('A', { customer_account: { mode: 'merchant_hosted' } }); current = { version: 3, customer_account: { mode: 'foreign-owner-value' } };
  await assert.rejects(() => op.cleanup(), { message: 'TEARDOWN_FAILED' }); assert.equal(current.customer_account.mode, 'foreign-owner-value');
}));
test('cleanup fails if supported revocation reports failure', async () => setup(async ledger => {
  const clients = { config, writable: async () => ({ customerSessions: { revoke: async () => ({ revoked: false, customer_session_id: 'cs_PLACEHOLDER' }) } }) } as unknown as VerifiedClients;
  await ledger.record({ resource: 'cs_PLACEHOLDER', type: 'customer_session', mode: 'test', sandbox: 'A', merchant: 'mer_PLACEHOLDER', sandboxId: 'test_PLACEHOLDER_A', createdBy: run, purpose: 'unit', cleanup: 'customer_session', owner: 'unit', reviewAt: '2000-02-01T00:00:00Z', owned: true });
  await assert.rejects(() => new Operator(clients, ledger, {} as Fixtures).cleanup(), { message: 'TEARDOWN_FAILED' }); assert.equal(ledger.state.resources[0].status, 'PENDING AUTHORIZED CLEANUP');
}));
test('supplied unowned resources are never cleaned up', async () => setup(async ledger => {
  let called = false; const clients = { config, writable: async () => { called = true; return {}; } } as unknown as VerifiedClients;
  await ledger.record({ resource: 'sub_PLACEHOLDER', type: 'subscription', mode: 'test', sandbox: 'A', merchant: 'mer_PLACEHOLDER', sandboxId: 'test_PLACEHOLDER_A', createdBy: run, purpose: 'unit', cleanup: 'subscription', owner: 'fixture-owner', reviewAt: '2000-02-01T00:00:00Z', owned: false });
  await new Operator(clients, ledger, {} as Fixtures).cleanup(); assert.equal(called, false);
}));
test('same explicit key is durably recorded in both sandbox journals', async () => setup(async ledger => {
  for (const sandbox of ['A', 'B'] as const) await ledger.action('isolation', sandbox, 'orders.create', [], async key => key, async () => {}, 'same-PLACEHOLDER-key');
  assert.equal(ledger.state.actions['A:isolation'].key, ledger.state.actions['B:isolation'].key);
}));

test('external gift funding uses a sanctioned customer ID read through the public client', async () => setup(async ledger => {
  const id = 'cus_FUNDING_PLACEHOLDER';
  await ledger.record({ resource: id, type: 'customer', mode: 'test', sandbox: 'A', merchant: 'mer_PLACEHOLDER', sandboxId: 'test_PLACEHOLDER_A', createdBy: run, purpose: 'supplied-fixture', cleanup: 'review', owner: 'unit', reviewAt: '2000-02-01T00:00:00Z', owned: false });
  let buyerId: string | undefined;
  const fake = { customers: { get: async (value: string) => { assert.equal(value, id); return { customer_id: id }; } }, giftCards: { create: async (body: any) => { buyerId = body.funding.source.buyer_id; return Object.defineProperty({ gift_card: { gift_card_id: 'gift_PLACEHOLDER' }, code: 'GIFT-PLACEHOLDER' },'lastResponse',{value:{},configurable:true}); } } };
  const clients = { config, clients: { A: fake }, writable: async () => fake } as unknown as VerifiedClients;
  const op = new Operator(clients, ledger, { values: { giftFundingCustomerId: id } } as unknown as Fixtures); await op.issueGiftCard('funded'); assert.equal(buyerId, id);
}));
test('synthetic unrecognized gift funding references are refused before issuance', async () => setup(async ledger => {
  let calls = 0; const clients = { config, clients: { A: { customers: { get: async () => { calls++; } } } } } as unknown as VerifiedClients;
  const op = new Operator(clients, ledger, { values: { giftFundingCustomerId: 'cus_UNSANCTIONED_PLACEHOLDER' } } as unknown as Fixtures);
  await assert.rejects(() => op.issueGiftCard('funded'), { message: 'SANCTIONED_FUNDING_CUSTOMER_REQUIRED' }); assert.equal(calls, 0);
}));
for(const initial of ['absent','null','object'] as const)test(`settings restore ${initial} snapshots with exact clearing and crash replay`,async()=>setup(async(ledger,dir)=>{
  let current:any={version:1,...(initial==='absent'?{}:{customer_account:initial==='null'?null:{mode:'flint_hosted'}})},lostApply=true,lostRestore=true;
  const effective={mode:'flint_hosted'},seen:any[]=[],cache=new Map<string,any>();
  const fake={settings:{get:async()=>structuredClone(current),getEffective:async()=>({customer_account:current.customer_account??effective}),update:async(body:any,options:any)=>{
    seen.push({body:structuredClone(body),key:options.idempotencyKey});if(cache.has(options.idempotencyKey))return cache.get(options.idempotencyKey);
    assert.equal(typeof body.expected_version,'number');assert.equal(body.expected_version,current.version);current={...current,...body,version:current.version+1};delete current.expected_version;if(body.customer_account===null)delete current.customer_account;
    const response=structuredClone(current);cache.set(options.idempotencyKey,response);
    if(body.customer_account?.mode==='merchant_hosted'&&lostApply){lostApply=false;throw new Error('lost apply');}
    if(body.customer_account?.mode!=='merchant_hosted'&&lostRestore){lostRestore=false;throw new Error('lost restore');}return response;
  }}};
  const clients={config,writable:async()=>fake} as unknown as VerifiedClients,fixtures={settingsAuthority:{A:{runOwned:true,owner:'unit',reviewAt:'2000-02-01T00:00:00Z'}}} as Fixtures;
  const op=new Operator(clients,ledger,fixtures);await assert.rejects(()=>op.settings('A',{customer_account:{mode:'merchant_hosted'}}));
  const loaded=new Ledger(join(dir,'ledger.json'),run);await loaded.load();assert.equal(loaded.state.settings['settings-A'].snapshot._presence.customer_account,initial==='object'?'value':initial);
  const resumed=new Operator(clients,loaded,fixtures);await resumed.settings('A',{customer_account:{mode:'merchant_hosted'}});assert.deepEqual(seen[0],seen[1]);
  await assert.rejects(()=>resumed.cleanup(),{message:'TEARDOWN_FAILED'});
  const afterCrash=new Ledger(join(dir,'ledger.json'),run);await afterCrash.load();await new Operator(clients,afterCrash,fixtures).cleanup();assert.deepEqual(seen[2],seen[3]);
  if(initial==='object')assert.deepEqual(current.customer_account,{mode:'flint_hosted'});else{assert.equal(Object.hasOwn(current,'customer_account'),false);assert.equal(seen[2].body.customer_account,null);}
  afterCrash.assertTracked();
}));
test('unsupported settings absence and null remain blocked before any write',async()=>setup(async ledger=>{
 for(const value of [undefined,null]){let writes=0;const clients={config,writable:async()=>({settings:{get:async()=>({version:1,checkout:value}),update:async()=>{writes++;}}})} as unknown as VerifiedClients;
 const op=new Operator(clients,ledger,{settingsAuthority:{A:{runOwned:true,owner:'unit',reviewAt:'2000-02-01T00:00:00Z'}}} as Fixtures);
 await assert.rejects(()=>op.settings('A',{checkout:{}}),{message:'SETTINGS_PATCH_NOT_RESTORABLE'});assert.equal(writes,0);}
}));

test('challenge probe satisfies order tax and embedded checkout inputs through the published SDK without payment', async () => setup(async ledger => {
  const orderId = 'ord_UNIT_FAKE', sessionId = 'cs_UNIT_FAKE', paths: string[] = [];
  const origin = 'http://localhost:4100', returnUrl = `${origin}/`;
  const zero = { amount: '0' as const, currency: 'USD' }, total = { amount: '200' as const, currency: 'USD' };
  const order: Order = {has_unshipped_quantity:false,is_on_payment_terms:false,loyalty:null,placed_on_account_at:null,active_payment_review_id:null,client_reference:null,created_at:'2000-01-01T00:00:00Z',custom_field_answers:[],deferred_promotions:[],invoice_id:null,merchant_id:'mer_UNIT_FAKE',paid_at:null,prepayment_order_id:null,subscription_delivery_number:null,supported_actions:[],updated_at:'2000-01-01T00:00:00Z',
    order_id: orderId, version: 5, charges: [], checkout_session_ids: [], discounts: [], fulfillments: [], gift_card_settlements: [], gift_card_tender_enabled: true, gift_cards: [], governing_delivery_selection_id: null, payment_intent_ids: [], refund_ids: [], return_credit_settlements: [], tips: [],  status: 'open', payment_status: 'unpaid', refund_status: 'none',
    line_items: [{digital_delivery_url:null,license_key_quantity:0,refundable:{quantity:0,subtotal_money:{amount:'0',currency:'USD'},discount_money:{amount:'0',currency:'USD'},tax_money:{amount:'0',currency:'USD'},total_money:{amount:'0',currency:'USD'}},backordered_quantity:0,expected_ship_date:null,order_edit_id:null,order_id:'ord_UNIT_FAKE',payment_link_line_item_key:null,product_type:'service',release_date:null,removed_quantity:0,type:'custom', order_line_item_id: 'oli_UNIT_FAKE', name: 'Gift card verification probe', quantity: 1, categories: [], bundle_components: [], inventory_snapshot: null, modifiers: [], purchased_gift_cards: [], selected_options: [], refunded_quantity: 0, unit_price_money: total, base_subtotal_money: total, subtotal_money: total, tax_money: zero, total_money: total, discount_money: zero, modifier_total_money: zero, refunded_money: zero, tax: { taxable: false } }],
    pricing_amounts: { additive_tax_money: zero, inclusive_tax_money: zero, charge_money: zero, discount_money: zero, requested_tip_money: zero, subtotal_money: total, tax_money: zero, total_money: total },
    settlement_amounts: {dispute_lost_money:{amount:'0',currency:'USD'},disputed_money:{amount:'0',currency:'USD'},overpaid_money:{amount:'0',currency:'USD'},released_money:{amount:'0',currency:'USD'},removed_money:{amount:'0',currency:'USD'}, written_off_money: zero,  outstanding_money: total, paid_money: zero,  net_collected_money: zero, refunded_money: zero, settled_tip_money: zero },
    tax: { enabled: true, mode: 'automatic', status: 'calculated',  },
  };
  const session: CheckoutSession = {can_apply_promotion_code:true,client_reference:null,created_at:'2000-01-01T00:00:00Z',custom_field_answers:[],merchant_id:'mer_UNIT_FAKE',supported_actions:[],updated_at:'2000-01-01T00:00:00Z', checkout_session_id: sessionId, order_id: orderId, status: 'open', surface: 'headless', page_origin: origin, payment_return_url: returnUrl, payments: { enabled_payment_options: ['card', 'affirm'] }, delivery_method_ids: [], delivery_selection_required: false, problems: [], is_in_recovery: false, type: 'order', version: 1 };
  const client = new Client({ baseUrl: 'https://api.staging.withflintpay.com', apiKey: 'flint_test_PLACEHOLDER', maxAttempts: 1, transport: async (input, init) => {
    const path = new URL(String(input)).pathname, method = init!.method!, headers = new Headers(init!.headers);
    const body = init!.body ? JSON.parse(String(init!.body)) : undefined;
    paths.push(`${method} ${path}`);
    if (method === 'POST') assert.ok(headers.get('Idempotency-Key'));
    if (method === 'POST' && path === '/v1/orders') {
      // An enabled merchant tax default requires explicit ad hoc line taxability.
      if (typeof body.line_items[0]?.tax?.taxable !== 'boolean') return Response.json({ request_id: 'req_UNIT_FAKE', error: { type: 'validation', code: 'ORDER_LINE_ITEM_TAX_INPUT_REQUIRED', message: 'Explicit line-item taxability is required.' } }, { status: 400 });
      assert.deepEqual(body, { line_items: [{ type: 'custom', name: 'Gift card verification probe', quantity: 1, unit_price_money: { amount: 200, currency: 'USD' }, fulfillment: { requirement: 'none' }, tax: { taxable: false } }], metadata: { e2e_run: run } });
      return Response.json({ request_id: 'req_UNIT_FAKE', data: order });
    }
    if (method === 'POST' && path === '/v1/checkout-sessions') {
      // Embedded checkout inherits Affirm, which requires a clean return destination.
      if (!body.payment_return_url) return Response.json({ request_id: 'req_UNIT_FAKE', error: { type: 'validation', code: 'EMBEDDED_PAYMENT_RETURN_URL_REQUIRED', message: 'Embedded Affirm checkout requires a success redirect URL.' } }, { status: 400 });
      assert.deepEqual(body, { type: 'order', order_id: orderId, surface: 'headless', page_origin: origin, payment_return_url: returnUrl });
      return Response.json({ request_id: 'req_UNIT_FAKE', data: { ...session, checkout_auth_token: 'fixture authority' } });
    }
    if (method === 'GET' && path === `/v1/orders/${orderId}`) return Response.json({ request_id: 'req_UNIT_FAKE', data: order });
    if (method === 'POST' && path === `/v1/orders/${orderId}/gift-cards`) {
      assert.equal(headers.get('Authorization'), 'Bearer fixture authority');
      assert.equal(headers.get('X-Checkout-Session-ID'), null);
      assert.equal(headers.get('X-Checkout-Session-Secret'), null);
      assert.equal(body.expected_version, 5);
      assert.match(body.code, /^E2ENOPE[A-Za-z0-9_-]{16}$/);
      return Response.json({ request_id: 'req_UNIT_FAKE', error: { type: 'validation', code: 'GIFT_CARD_CHALLENGE_REQUIRED', message: 'Complete the verification challenge.' } }, { status: 400 });
    }
    assert.equal(method, 'POST'); assert.equal(path, `/v1/checkout-sessions/${sessionId}/close`);
    assert.deepEqual(body, {});
    return Response.json({ request_id: 'req_UNIT_FAKE', data: { ...session, status: 'closed' } });
  } });
  const clients = { config: { ...config, origins: { storefrontA: origin } }, writable: async () => client } as unknown as VerifiedClients;
  await new Operator(clients, ledger, {} as Fixtures).tripGiftChallenge();
  assert.deepEqual(paths, ['POST /v1/orders', 'POST /v1/checkout-sessions', `GET /v1/orders/${orderId}`, `POST /v1/orders/${orderId}/gift-cards`, `POST /v1/checkout-sessions/${sessionId}/close`]);
  assert.ok(ledger.state.giftChallengeTrippedAt);
  assert.ok(ledger.state.resources.some(resource => resource.type === 'checkout_session' && resource.status === 'CLEANED UP'));
}));

for(const trips of [true,false])test(`challenge trip ${trips?'proves a shared dimension':'fails at the bounded lookup limit'} without merchant apply or persisted codes`,async()=>setup(async(ledger,dir)=>{
 let sessionCount=0,lookups=0;const requests:any[]=[],codes:string[]=[];
 const fake={orders:{get:async()=>({version:5}),applyGiftCard:async(_id:string,body:any,options:any)=>{lookups++;requests.push(options);codes.push(body.code);assert.match(body.code,/^E2ENOPE[A-Za-z0-9_-]{16}$/);assert.equal('Flint-Gift-Card-Challenge'in body,false);const code=trips&&(sessionCount>1||lookups===2)?'GIFT_CARD_CHALLENGE_REQUIRED':'GIFT_CARD_UNAVAILABLE';throw new errors.InvalidRequestError('fixture',{outcome:'response',retryAllowed:false,...({status:400,headers:{},attempts:1,durationMs:1}),code:code});}},checkoutSessions:{close:async()=>({})}};
 const clients={config:{...config,origins:{storefrontA:'http://localhost:4100'}},writable:async()=>fake} as unknown as VerifiedClients,op=new Operator(clients,ledger,{} as Fixtures);
 op.execute=async step=>{
   const session=step.operation==='checkoutSessions.create';if(session)sessionCount++;const id=`${session?'cs':'ord'}_fixture_${sessionCount+(!session?1:0)}`;
   await ledger.record({resource:id,type:session?'checkout_session':'order',mode:'test',sandbox:'A',merchant:'mer_PLACEHOLDER',sandboxId:'test_PLACEHOLDER_A',createdBy:run,purpose:'gift-challenge-probe',cleanup:session?'checkout_session':'review',owner:'unit',reviewAt:'2000-02-01T00:00:00Z',owned:true});
   return {data:session?{checkout_session_id:id,checkout_auth_token:'fixture authority'}:{order_id:id}};
 };
 if(trips){await op.tripGiftChallenge();assert.equal(sessionCount,2);assert.equal(lookups,3);assert.ok(ledger.state.giftChallengeTrippedAt);await op.tripGiftChallenge();assert.equal(sessionCount,3);assert.equal(lookups,4);}else{await assert.rejects(()=>op.tripGiftChallenge(),{code:'CHALLENGE_TRIP_NOT_OBSERVED'});assert.equal(sessionCount,3);assert.equal(lookups,15);}
 assert.ok(requests.every(options=>options.authMode==='checkout'&&options.apiKey===undefined&&options.maxAttempts===1));assert.ok(ledger.state.resources.filter(resource=>resource.type==='checkout_session').every(resource=>resource.status==='CLEANED UP'));
 const saved=await import('node:fs/promises').then(fs=>fs.readFile(join(dir,'ledger.json'),'utf8'));for(const code of codes)assert.equal(saved.includes(code),false);assert.equal(saved.includes('fixture authority'),false);
}));

// Exchange orders materialize after confirmation through the asynchronous return effect.
test('return proposals track the resolution before a replacement order exists', async () => setup(async ledger => {
  const reviewAt = '2000-02-01T00:00:00Z';
  await ledger.record({ resource: 'ret_PLACEHOLDER', type: 'return', mode: 'test', sandbox: 'A', merchant: config.pins.A.merchantId, sandboxId: config.pins.A.sandboxId, createdBy: run, purpose: 'unit', cleanup: 'review', owner: 'unit', reviewAt, owned: true });
  let calls = 0;
  const clients = { config, writable: async () => ({ returnResolutions: { create: async () => {
    calls++; return Object.defineProperty({ return_resolution_id: 'rres_PLACEHOLDER', status: 'proposed' },'lastResponse',{value:{},configurable:true});
  } } }) } as unknown as VerifiedClients;
  const op = new Operator(clients, ledger, {} as Fixtures);
  const step: PlanStep = { name: 'exchange-proposal', sandbox: 'A', operation: 'returnResolutions.create', args: [{return_id:'ret_PLACEHOLDER', resolution_type: 'exchange', line_items: [{ return_line_item_id: 'rtli_PLACEHOLDER', quantity: 1 }] }], creates: [{ type: 'return_resolution', path: 'return_resolution_id', cleanup: 'return_resolution', reviewAt }], purpose: 'unit-exchange' };
  assert.throws(() => op.validate({ ...step, creates: [] }), { code: 'ALL_CREATED_RESOURCES_MUST_BE_TRACKED' });
  await op.execute(step); await op.execute(step);
  assert.equal(calls, 1);
  assert.deepEqual(ledger.state.resources.map(r => [r.type, r.resource]), [['return', 'ret_PLACEHOLDER'], ['return_resolution', 'rres_PLACEHOLDER']]);
}));

for(const initial of ['open','voided'] as const)test(`invoice cleanup recognizes voided after ${initial}`,async()=>setup(async ledger=>{
  let status:string=initial,voids=0;
  const fake={invoices:{get:async()=>({status}),void:async()=>{voids++;status='voided';return {status};}}};
  const clients={config,writable:async()=>fake} as unknown as VerifiedClients;
  await ledger.record({resource:'inv_PLACEHOLDER',type:'invoice',mode:'test',sandbox:'A',merchant:config.pins.A.merchantId,sandboxId:config.pins.A.sandboxId,createdBy:run,purpose:'unit',cleanup:'invoice',owner:'unit',reviewAt:'2000-02-01T00:00:00Z',owned:true});
  await new Operator(clients,ledger,{} as Fixtures).cleanup();
  assert.equal(voids,initial==='open'?1:0);assert.equal(ledger.state.resources[0].status,'CLEANED UP');ledger.assertTracked();
}));
