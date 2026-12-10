import {errors} from '@flintpay/node';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {Client,SdkError} from '@flintpay/node';
import type {Order} from '@flintpay/node';
import {Checkouts} from '../../src/server/flint/checkouts.ts';
import type {MutationContext} from '../../src/server/flint/checkouts.ts';
import {createAuth} from '../../src/server/flint/auth.ts';
import {PaymentEngine} from '../../src/server/payments/engine.ts';
import {Store} from '../../src/server/store/db.ts';
import type {ActionRecord,CheckoutRecord} from '../../src/server/store/db.ts';
import {condition} from '../../src/server/flint/errors.ts';
import {flintError,flintErrorBody} from './support/flint-error.ts';
import type {ReadCheckout} from '../../src/server/flint/checkouts.ts';
import {savedCardOnTheWay} from '../../src/shared/complete.ts';
import type {CheckoutState} from '../../src/shared/types.ts';

function fixture(){
  const store=new Store(':memory:');
  const order={order_id:'ord_fixture',version:3} as unknown as Order;
  const verification={customer_verification_id:'verification_fixture',status:'code_sent',purpose:'confirm_saved_payment_method',channel:'sms'};
  store.run('INSERT INTO checkouts(checkout_ref,session_hash,kind,order_id,checkout_session_id,checkout_auth_token,details,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)','chk_fixture','session_fixture','order',order.order_id,'checkout_fixture','local-fixture',JSON.stringify({verification}),Date.now(),Date.now());
  const payments=Object.assign(Object.create(PaymentEngine.prototype) as PaymentEngine,{store,read:async()=>order});
  const checkouts=Object.assign(Object.create(Checkouts.prototype) as Checkouts,{store,payments});
  const mutate=<T>(code:string,call:(record:CheckoutRecord,key:string,context:MutationContext)=>Promise<T>,kind='checkout_verification_confirm')=>checkouts.mutate('chk_fixture',kind,{code_hash:createHash('sha256').update(code).digest('hex')},call);
  const actions=()=>store.all<ActionRecord>('SELECT * FROM actions ORDER BY rowid');
  const savedVerification=()=>checkouts.details(checkouts.record('chk_fixture')).verification;
  return {store,order,verification,mutate,actions,savedVerification,close:()=>store.close()};
}

test('wrong SMS checks reject their attempts so a changed code can confirm under a fresh key',async()=>{
  const f=fixture();
  const client=new Client({baseUrl:'https://sdk.example.invalid',maxAttempts:1,transport:async(input,init)=>{
    const request=new Request(input,init),body=await request.json() as {code:string};
    const wrong=body.code==='000000';
    const answer=wrong?flintErrorBody(400,'INVALID_REQUEST',{param:'code',code:'INVALID_VALUE'}):flintErrorBody(503,'SERVICE_UNAVAILABLE');
    return new Response(JSON.stringify({error:answer}),{status:wrong?400:503,headers:{'Content-Type':'application/json'}});
  }});
  const auth=createAuth('local-fixture'),calls:{code:string;key:string;verification_id:string|undefined}[]=[];
  const confirm=(code:string)=>f.mutate(code,async(record,key,context)=>{
    calls.push({code,key,verification_id:context.customer_verification_id});
    if(code==='123456')return 'confirmed';
    return client.checkoutSessions.confirmCustomerVerification(record.checkout_session_id!,context.customer_verification_id!,{code},auth.checkout(record,key));
  });
  try{
    await assert.rejects(()=>confirm('000000'),error=>error instanceof SdkError&&error.outcome==='response'&&error.status===400&&condition(error,'verification')==='CUSTOMER_VERIFICATION_CODE_INVALID');
    assert.equal(f.actions()[0]?.status,'rejected');assert.deepEqual(f.savedVerification(),f.verification);
    assert.equal(await confirm('123456'),'confirmed');
    assert.deepEqual(f.actions().map(action=>action.status),['rejected','succeeded']);
    assert.equal(new Set(calls.map(call=>call.key)).size,2);
    assert.deepEqual(calls.map(call=>call.verification_id),Array(2).fill(f.verification.customer_verification_id));
  }finally{f.close();}
});

const response=(status:number,code:string,kind:string='server',outcome:SdkError['outcome']='response')=>new errors.ApiError('Fixture uncertain response',{outcome:outcome,retryAllowed:true,...({status,headers:{},attempts:1,durationMs:1}),code:code});
for(const [label,kind,error] of [
  ['another mutation with the unavailable response','checkout_verification',response(503,'SERVICE_UNAVAILABLE')],
  ['a 503 response that says the outcome is unknown','checkout_verification_confirm',flintError(503,'SERVICE_UNAVAILABLE',{reason:'outcome_unknown'})],
  ['the unavailable code with another 5xx status','checkout_verification_confirm',response(500,'SERVICE_UNAVAILABLE')],
  ['an unknown outcome with the unavailable code','checkout_verification_confirm',response(503,'SERVICE_UNAVAILABLE','server','unknown')],
  ['a transport failure','checkout_verification_confirm',new errors.ConnectionError('Fixture lost response',{outcome:'unknown',retryAllowed:true})],
  ['a protocol failure with response metadata','checkout_verification_confirm',response(503,'SERVICE_UNAVAILABLE','protocol')],
  ['an idempotency operation still in progress','checkout_verification_confirm',response(409,'IDEMPOTENCY_KEY_IN_PROGRESS','conflict')],
] as const)test(`${label} keeps changed input fenced and replays the original key and context`,async()=>{
  const f=fixture(),calls:{key:string;context:MutationContext}[]=[];let fail=true;
  const call=async(_record:CheckoutRecord,key:string,context:MutationContext)=>{calls.push({key,context:JSON.parse(JSON.stringify(context)) as MutationContext});if(fail)throw error;return 'confirmed';};
  try{
    await assert.rejects(()=>f.mutate('999999',call,kind),caught=>caught===error);
    const pending=f.actions()[0]!;assert.equal(pending.status,'unknown');assert.deepEqual(f.savedVerification(),f.verification);
    await assert.rejects(()=>f.mutate('123456',call,kind),{code:'ACTION_RECONCILIATION_REQUIRED'});assert.equal(calls.length,1);
    f.order.version=4;fail=false;
    assert.equal(await f.mutate('999999',call,kind),'confirmed');assert.deepEqual(calls[1],calls[0]);
    assert.equal(f.actions().length,1);assert.equal(f.actions()[0]?.status,'succeeded');assert.equal(f.actions()[0]?.idempotency_key,pending.idempotency_key);
  }finally{f.close();}
});

test('a payment that keeps the card for the buyer to confirm is remembered, and any other payment clears it',()=>{
  const f=fixture();
  const checkouts=Object.assign(Object.create(Checkouts.prototype) as Checkouts,{store:f.store});
  const read=(requiresCode:boolean)=>({record:checkouts.record('chk_fixture'),session:{save_payment_method_requires_verification:requiresCode}}) as unknown as ReadCheckout;
  const awaiting=()=>checkouts.details(checkouts.record('chk_fixture')).awaiting_card_save;
  try{
    checkouts.rememberCardSave(read(false),{save_payment_method:true,save_payment_method_phone:'+14155552671'});
    assert.equal(awaiting(),true);
    // The rest of the checkout's details are kept.
    assert.deepEqual(checkouts.details(checkouts.record('chk_fixture')).verification,f.verification);
    checkouts.rememberCardSave(read(false),{save_payment_method:true});
    assert.equal(awaiting(),undefined,'a card saved without a code waits for nothing');
    checkouts.rememberCardSave(read(true),{save_payment_method:true});
    assert.equal(awaiting(),true,'a card that needs an emailed code waits for it');
    checkouts.rememberCardSave(read(true),{save_payment_method:false});
    assert.equal(awaiting(),undefined);
  }finally{f.close();}
});

test('the confirmation waits for the saved card only until Flint reports it, and not for a payment that skipped the save',()=>{
  const paid=(extra:{session?:object;attempt?:object}={})=>({kind:'order',next:'done',order:{payment_status:'paid'},session:{status:'paid',...extra.session},attempt:extra.attempt??null}) as unknown as CheckoutState;
  assert.equal(savedCardOnTheWay(paid(),true),true);
  assert.equal(savedCardOnTheWay(paid(),false),false);
  assert.equal(savedCardOnTheWay(paid({session:{payment_method_save:{status:'pending',email_confirmation_required:false}}}),true),false);
  assert.equal(savedCardOnTheWay(paid({attempt:{status:'succeeded',is_resumable:false,payment_method_save:{status:'not_saved',reason:'payment_method_not_saveable'}}}),true),false);
  const confirming={...paid(),order:{payment_status:'unpaid'}} as unknown as CheckoutState;
  assert.equal(savedCardOnTheWay(confirming,true),false);
});
