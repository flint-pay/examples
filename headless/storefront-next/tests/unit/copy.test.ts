import {test} from 'node:test';
import assert from 'node:assert/strict';
import {declineMessage,intervalUnit} from '../../src/shared/copy.ts';

test('billing interval units follow the public billing_interval values and pluralize by count',()=>{
  const expected={daily:'day',weekly:'week',monthly:'month',yearly:'year'};
  for(const [interval,unit] of Object.entries(expected)){
    assert.equal(intervalUnit(interval,1),unit);assert.equal(intervalUnit(interval,2),`${unit}s`);
    assert.equal(intervalUnit(unit,1),unit,'the singular alias still works');assert.equal(intervalUnit(unit,3),`${unit}s`);
  }
});

test('insufficient funds guidance uses bank copy only for the failed ACH legs', async()=>{
  const {declineMessageCode}=await import('../../src/shared/checkout-logic.ts');
  const state=(types:string[],failed:string[]=types.map((_,i)=>`pi_${i}`))=>({
    attempt:{last_payment_error:{code:'insufficient_funds'},payment_intents:types.map((_,i)=>({payment_intent_id:`pi_${i}`,status:failed.includes(`pi_${i}`)?'requires_payment_method':'succeeded'}))},
    order:{payment_intents:types.map((type,i)=>({payment_intent_id:`pi_${i}`,payment_source:{type}}))},
  }) as unknown as Parameters<typeof declineMessageCode>[0];
  assert.match(declineMessage(declineMessageCode(state(['ach_debit']))),/Your bank declined.*not enough funds/);
  assert.match(declineMessage(declineMessageCode(state(['card']))),/^This payment was declined/);
  assert.equal(declineMessageCode(state(['ach_debit','card'])), 'insufficient_funds');
  assert.equal(declineMessageCode(state(['card','ach_debit'],['pi_1'])), 'bank_insufficient_funds');
  assert.equal(declineMessageCode(state(['unknown'])), 'insufficient_funds');
  assert.equal(declineMessageCode(state(['ach_debit'],[])), 'insufficient_funds');
  const other=state(['ach_debit']);other.attempt!.last_payment_error={code:'bank_account_closed'};
  assert.equal(declineMessageCode(other),'bank_account_closed');
});

test('a stale delivery selection blocks payment until the buyer chooses again', async()=>{
  const {serverBlockers}=await import('../../src/shared/checkout-logic.ts');
  const usd=(amount:string)=>({amount,currency:'USD'});
  const state=(problems:unknown[])=>({checkout_ref:'chk_unit',kind:'order',collection_kind:'processor',next:'new_payment',notices:[],approved_outstanding_money:usd('2400'),
    session:{status:'open',delivery_selection_required:true,problems},delivery_selection:{delivery_selection_id:'dsel_unit',status:'selected',choices:[]},
    order:{order_id:'ord_unit',line_items:[],pricing_amounts:{subtotal_money:usd('2400'),total_money:usd('2400')},settlement_amounts:{outstanding_money:usd('2400')},tax:null}}) as unknown as Parameters<typeof serverBlockers>[0];
  assert.equal(serverBlockers(state([{code:'delivery_selection_stale',severity:'error',blocks_completion:true}])).includes('delivery_selection_missing'),true);
  assert.equal(serverBlockers(state([])).includes('delivery_selection_missing'),false);
});
