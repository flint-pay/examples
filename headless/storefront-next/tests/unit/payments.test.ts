import {test} from 'node:test';
import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Order,OrderPaymentAttempt,PayOrderRequest,RequestOptions} from '@flintpay/sdk';
import {Flint,FlintError} from '@flintpay/sdk';
import {Store} from '../../src/server/store/db.ts';
import {flintError} from './support/flint-error.ts';
import type {CheckoutRecord,ActionRecord} from '../../src/server/store/db.ts';
import {createAuth} from '../../src/server/flint/auth.ts';
import {PaymentEngine,acceptedAllocation,approvalMatches,collectionKind,resolvesJob} from '../../src/server/payments/engine.ts';
import type {PayInput} from '../../src/server/payments/engine.ts';
import {projectClientAction} from '../../src/server/flint/projection.ts';
import {nextStep} from '../../src/server/payments/next-step.ts';

const money=(amount:number)=>({amount,currency:'USD'});
function order(amount=1800):Order{return {order_id:'example-order',payment_status:'unpaid',version:5,settlement_amounts:{outstanding_money:money(amount)},payment_collection:{stripe:{elements:{}}}} as unknown as Order;}
function attempt(status:string,is_resumable=false,id='example-attempt'):OrderPaymentAttempt{return {order_payment_attempt_id:id,status,is_resumable} as OrderPaymentAttempt;}
function input(amount=1800):PayInput{return {approved_outstanding_money:money(amount),approved_collection_kind:'processor'};}
function trialOrder():Order{return {...order(0),status:'open',payment_status:'paid',subscription_plan_id:'example-plan',setup_collection:{stripe:{elements:{mode:'setup'}}}} as Order;}
test('a zero-dollar paid trial still submits setup and waits for its subscription',async()=>{
  const store=new Store(':memory:');const calls:PayOrderRequest[]=[];let current=trialOrder();
  const client={orders:{get:async()=>current,pay:async(orderId:string,body:PayOrderRequest)=>{calls.push(body);current={...current,status:'closed',setup_collection:undefined};return {order:current,order_payment_attempt:attempt('succeeded')};},getPaymentAttempt:async()=>attempt('succeeded')}} as unknown as Flint;
  try{
    const row=record(store);store.run("UPDATE checkouts SET kind='subscription',last_attempt_id=NULL WHERE checkout_ref=?",row.checkout_ref);const engine=new PaymentEngine(client,createAuth('local-fixture'),store);
    assert.equal(engine.next({order:current,unknown:false}),'new_payment');
    const result=await engine.start(row.checkout_ref,{approved_outstanding_money:money(0),approved_collection_kind:'setup',credential:{kind:'payment_method_token',value:'pm_trial'},buyer_contact:{email:'buyer@example.test'}});
    assert.equal(calls.length,1);assert.equal(calls[0]!.action,'setup');assert.deepEqual(calls[0]!.setup_payment_source,{credential_type:'stripe_payment_method',stripe:{payment_method:'pm_trial'}});assert.equal(engine.next(result),'wait');
    await engine.start(row.checkout_ref,{approved_outstanding_money:money(0),approved_collection_kind:'setup',credential:{kind:'payment_method_token',value:'pm_duplicate'}});assert.equal(calls.length,1);
    assert.equal(engine.next({...result,order:{...result.order,subscription_id:'example-subscription'}}),'done');
  }finally{store.close();}
});
test('paid zero-dollar trial cannot erase an unknown setup request or hide authentication',()=>{
  const store=new Store(':memory:');try{
    const row=record(store);const engine=new PaymentEngine(new Flint(),createAuth('local-fixture'),store);const job=engine.job(row,'pay',{action:'setup',setup_payment_source:{credential_type:'stripe_payment_method',stripe:{payment_method:'pm_trial'}}});store.run("UPDATE actions SET status='unknown' WHERE action_id=?",job.action_id);
    const current=trialOrder();const result=engine.observe(row,current,undefined);assert.equal(result.unknown,true);assert.ok(engine.unresolved(row));assert.equal(resolvesJob(job,current,undefined),false);
    assert.equal(engine.next({order:current,attempt:attempt('requires_action',true),unknown:false}),'authenticate');assert.equal(engine.next({order:current,attempt:attempt('processing',true),unknown:false}),'resume');
    assert.equal(engine.next({order:current,attempt:attempt('failed'),unknown:false}),'new_payment');assert.equal(engine.next({order:current,attempt:attempt('succeeded'),unknown:false}),'wait');
    assert.equal(engine.next({order:{...order(),payment_status:'paid'},unknown:false}),'done');assert.equal(engine.next({order:{...order(0),payment_status:'paid',subscription_plan_id:'example-plan',subscription_id:'example-subscription'},unknown:false}),'done');
    assert.equal(engine.next({order:{...order(0),payment_status:'paid'},unknown:false}),'done');assert.equal(resolvesJob(job,{...order(0),payment_status:'paid'},undefined),true);
  }finally{store.close();}
});
function giftOrder():Order{return {...order(),gift_cards:[{gift_card_id:'example-gift'}],gift_card_estimate:{can_pay:true,order_version:5,gift_card_money:money(1800),processor_money:money(0),gift_cards:[{gift_card_id:'example-gift',amount_money:money(1800)}]}} as unknown as Order;}
test('collection kind distinguishes zero-balance orders from subscription setup',()=>{
  assert.equal(collectionKind(order(),'order'),'processor');assert.equal(collectionKind(order(0),'order'),'settlement');assert.equal(collectionKind(giftOrder(),'order'),'settlement');
  assert.equal(collectionKind(order(0),'subscription'),'unavailable');assert.equal(collectionKind({...order(0),setup_collection:{stripe:{}}} as Order,'subscription'),'setup');
});
test('approval rejects both increases and decreases, currency changes, and collection switches',()=>{
  assert.equal(approvalMatches(order(),'order',input()),true);assert.equal(approvalMatches(order(1700),'order',input()),false);assert.equal(approvalMatches(order(1900),'order',input()),false);
  assert.equal(approvalMatches(order(),'order',{...input(),approved_outstanding_money:{amount:1800,currency:'CAD'}}),false);assert.equal(approvalMatches(order(0),'order',input(0)),false);
});
test('gift acceptance compares server order version and gift value and copies the exact allocation',()=>{
  const current=giftOrder();const approval:PayInput={...input(),approved_collection_kind:'settlement',approved_order_version:5,approved_gift_card_money:money(1800)};
  assert.equal(approvalMatches(current,'order',approval),true);assert.equal(approvalMatches(current,'order',{...approval,approved_order_version:4}),false);assert.equal(approvalMatches(current,'order',{...approval,approved_gift_card_money:money(1700)}),false);
  assert.deepEqual(acceptedAllocation(current),{order_version:5,gift_card_money:money(1800),processor_money:money(0),gift_cards:[{gift_card_id:'example-gift',amount_money:money(1800)}]});
  assert.equal(acceptedAllocation(order()),undefined);assert.throws(()=>acceptedAllocation({...current,gift_card_estimate:{...current.gift_card_estimate!,can_pay:false}}));
});
for(const [status,resumable,next] of [['succeeded',false,'done'],['partially_succeeded',false,'pay_remaining'],['failed',false,'new_payment'],['canceled',false,'new_payment'],['expired',false,'new_payment'],['requires_capture',false,'capture'],['requires_action',true,'authenticate'],['processing',true,'resume'],['processing',false,'wait'],['finalizing',false,'wait']] as const)test(`next step for ${status}/${resumable}`,()=>assert.equal(nextStep(attempt(status,resumable)),next));
test('ACH classification matches the real order payment source by leg ID',()=>{
  const current={...order(),payment_intents:[{payment_intent_id:'example-intent',payment_source:{type:'ach_debit'}}]} as unknown as Order;
  const pending={...attempt('processing'),payment_intents:[{payment_intent_id:'example-intent'}]} as OrderPaymentAttempt;
  assert.equal(nextStep(pending,current),'bank_processing');assert.equal(nextStep({...pending,is_resumable:true},current),'resume');assert.equal(nextStep(pending,{...current,payment_intents:[]}),'wait');
});
function record(store:Store):CheckoutRecord{
  store.run('INSERT INTO checkouts(checkout_ref,session_hash,kind,order_id,checkout_session_id,checkout_auth_token,last_attempt_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)','example-checkout','example-session','order','example-order','example-remote-session','local-token','prior-attempt',Date.now(),Date.now());
  return store.get<CheckoutRecord>('SELECT * FROM checkouts WHERE checkout_ref=?','example-checkout')!;
}
test('a saved payment with string amounts replays its key and integer minor units',async()=>{
  const store=new Store(':memory:');
  try{
    const row=record(store);
    const client=new Flint({fetch: async(input,init)=>{
      const request=new Request(input,init);
      assert.equal(request.headers.get('Idempotency-Key'),'pay-example-checkout-1');
      assert.deepEqual(await request.json(),{action:'pay',expected_outstanding_money:money(1800)});
      return Response.json({data:{order:{...order(0),payment_status:'paid'}}});
    }});
    const engine=new PaymentEngine(client,createAuth('local-fixture'),store);
    const legacy=JSON.stringify({action:'pay',expected_outstanding_money:{amount:'1800',currency:'USD'}});
    const key='pay-example-checkout-1';
    store.run("INSERT INTO actions(action_id,resource,kind,idempotency_key,body,body_hash,status,created_at) VALUES(?,?,?,?,?,?,'unknown',?)",key,engine.resource(row),'pay',key,legacy,'legacy',Date.now());
    assert.equal((await engine.resume(row.checkout_ref)).order.payment_status,'paid');
    assert.equal(engine.unresolved(row),undefined);
  }finally{store.close();}
});
test('payment journal admits one durable body and clears the prior attempt atomically',()=>{
  const store=new Store(':memory:');try{
    const row=record(store);const engine=new PaymentEngine(new Flint(),createAuth('local-fixture'),store);const body={action:'pay' as const,payment_source:{credential_type:'stripe_payment_method' as const,stripe:{payment_method:'pm_fixture'}},expected_outstanding_money:money(1800)};
    const job=engine.job(row,'pay',body);assert.equal(engine.record(row.checkout_ref).last_attempt_id,null);assert.equal(JSON.parse(job.body!).payment_source.stripe.payment_method,'pm_fixture');
    const duplicate=engine.job(row,'pay',{...body,expected_outstanding_money:money(1900)});assert.equal(duplicate.idempotency_key,job.idempotency_key);assert.equal(duplicate.body,job.body);
    assert.throws(()=>store.run('INSERT INTO actions(action_id,resource,kind,idempotency_key,body_hash,created_at) VALUES(?,?,?,?,?,?)','duplicate','order:example-order','pay','duplicate','hash',Date.now()));
    engine.complete(job,attempt('succeeded'));assert.equal(store.get<ActionRecord>('SELECT * FROM actions WHERE action_id=?',job.action_id)?.body,null);
  }finally{store.close();}
});
test('return resume reuses a completed key without advancing sequence or admitting another call',()=>{
  const store=new Store(':memory:');try{
    const row=record(store);const engine=new PaymentEngine(new Flint(),createAuth('local-fixture'),store);const body={action:'resume' as const,order_payment_attempt_id:'prior-attempt'};
    const job=engine.job(row,'resume',body,'return-key');engine.complete(job,attempt('processing',false,'prior-attempt'));const seq=engine.record(row.checkout_ref).resume_seq;
    assert.equal(engine.job(row,'resume',body,'return-key').status,'succeeded');assert.equal(engine.record(row.checkout_ref).resume_seq,seq);
    assert.throws(()=>engine.job(row,'resume',{...body,order_payment_attempt_id:'other-attempt'},'return-key'));
  }finally{store.close();}
});
test('a payment Flint refuses ends once the order shows nothing running, but a lost try keeps waiting',async()=>{
  const limited=()=>new FlintError('Too many unsuccessful card payments.',{status:429,code:'RATE_LIMIT_EXCEEDED',outcome:'unknown',retry:'same_request'});
  const refused=()=>new FlintError('Fixture refusal.',{status:409,code:'ACTION_NOT_ALLOWED',outcome:'unknown',retry:'none'});
  const body={action:'pay' as const,payment_source:{credential_type:'stripe_payment_method' as const,stripe:{payment_method:'pm_fixture'}},expected_outstanding_money:money(1800)};
  const run=async(error:()=>FlintError,current:Order,status:'pending'|'unknown'='pending')=>{
    const store=new Store(':memory:');let calls=0;
    try{
      const row=record(store),client={orders:{get:async()=>current,getPaymentAttempt:async()=>current.active_payment_attempt,pay:async()=>{calls++;throw error();}}} as unknown as Flint;
      const engine=new PaymentEngine(client,createAuth('local-fixture'),store),job=engine.job(row,'pay',body);
      const result=await engine.execute(engine.record(row.checkout_ref),{...job,status},()=>{}).catch((thrown:unknown)=>thrown);
      return {result,calls,open:!!engine.unresolved(row)};
    }finally{store.close();}
  };
  for(const error of [limited,refused]){
    const over=await run(error,order());assert.ok(over.result instanceof FlintError);assert.equal(over.calls,1);assert.equal(over.open,false);
  }
  const running=await run(refused,{...order(),active_payment_attempt:attempt('requires_action',true)} as Order);
  assert.equal(running.calls,1);assert.equal(running.open,false);assert.equal((running.result as {unknown:boolean}).unknown,false);
  const lost=await run(limited,order(),'unknown');assert.equal(lost.open,true);assert.equal((lost.result as {unknown:boolean}).unknown,true);
});
test('an earlier terminal attempt does not prove a new unknown payment completed',()=>{
  const job={kind:'pay',attempt_id:null} as ActionRecord;const current=order();assert.equal(resolvesJob(job,current,attempt('succeeded',false,'prior-attempt')),false);
  assert.equal(resolvesJob(job,{...current,active_payment_attempt:attempt('processing')},attempt('processing')),true);
  assert.equal(resolvesJob({kind:'resume',attempt_id:'example-attempt'} as ActionRecord,{...current,active_payment_attempt:attempt('requires_action',true)},attempt('requires_action',true)),false);
  assert.equal(resolvesJob({kind:'cancel',attempt_id:'example-attempt'} as ActionRecord,current,attempt('canceled')),true);
});
async function paymentRetries<T>(t:TestContext,pending:Promise<T>):Promise<T>{
  for(const delay of [500,1000,2000]){
    await new Promise<void>(resolve=>setImmediate(resolve));
    t.mock.timers.tick(delay);
  }
  return pending;
}
for(const scenario of [
  {name:'request never reached Flint',status:'succeeded',accepted:false},
  {name:'attempt failed before its response was lost',status:'failed',accepted:true},
  {name:'attempt canceled before its response was lost',status:'canceled',accepted:true},
])test(`unknown payment recovers its persisted original request when ${scenario.name}`,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const directory=mkdtempSync(join(tmpdir(),'storefront-payment-recovery-'));const path=join(directory,'app.sqlite');let store=new Store(path);
  const sends:{body:PayOrderRequest;key:string|undefined;mode:string|undefined}[]=[];
  let losing=true;let executions=0;let response:{order:Order;order_payment_attempt:OrderPaymentAttempt}|undefined;
  const client={orders:{
    get:async()=>order(),
    getPaymentAttempt:async()=>{throw new Error('no attempt ID should be remembered before recovery');},
    pay:async(orderId:string,body:PayOrderRequest,options:RequestOptions)=>{
      sends.push({body:structuredClone(body),key:options.idempotencyKey,mode:options.token?'checkout':undefined});
      if(!response&&(!losing||scenario.accepted)){
        executions++;response={order:scenario.status==='succeeded'?{...order(0),payment_status:'paid'}:order(),order_payment_attempt:attempt(scenario.status)};
      }
      if(losing)throw new FlintError('local lost response',{code:'connection_error',outcome:'unknown',retry:'same_request'});
      return response;
    },
  }} as unknown as Flint;
  try{
    const row=record(store);let engine=new PaymentEngine(client,createAuth('local-fixture'),store);
    const approved={...input(),credential:{kind:'payment_method_token' as const,value:'pm_original'},buyer_contact:{email:'buyer@example.test'},save_payment_method:true};
    const first=await paymentRetries(t,engine.start(row.checkout_ref,approved));
    assert.equal(sends.length,4);assert.equal(first.attempt,undefined);assert.equal(first.unknown,true);assert.equal(engine.next(first),'resume');
    const saved=engine.unresolved(engine.record(row.checkout_ref))!;assert.equal(saved.status,'unknown');assert.ok(saved.body);
    for(let read=0;read<3;read++){
      const current=await engine.status(row.checkout_ref);assert.equal(engine.next(current),'resume');assert.equal(current.attempt,undefined);
      assert.deepEqual(engine.unresolved(engine.record(row.checkout_ref)),saved);
    }
    assert.equal(sends.length,4);
    store.close();store=new Store(path);engine=new PaymentEngine(client,createAuth('local-fixture'),store);
    assert.equal(engine.next(await engine.status(row.checkout_ref)),'resume');assert.deepEqual(engine.unresolved(engine.record(row.checkout_ref)),saved);
    losing=false;const recovered=await engine.resume(row.checkout_ref);
    assert.equal(sends.length,5);assert.equal(executions,1);
    assert.ok(sends.every(send=>send.key===saved.idempotency_key&&send.mode==='checkout'));
    assert.ok(sends.every(send=>JSON.stringify(send.body)===saved.body));
    assert.equal(recovered.unknown,false);assert.equal(recovered.attempt?.status,scenario.status);assert.equal(engine.next(recovered),scenario.status==='succeeded'?'done':'new_payment');
    assert.equal(engine.unresolved(engine.record(row.checkout_ref)),undefined);assert.equal(engine.record(row.checkout_ref).pay_seq,1);assert.equal(engine.record(row.checkout_ref).resume_seq,0);
    assert.equal(store.get<ActionRecord>('SELECT * FROM actions WHERE action_id=?',saved.action_id)?.body,null);
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});
test('a repeated pay click replays the unknown request instead of using a new credential or approval',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const store=new Store(':memory:');const sends:{body:PayOrderRequest;key:string|undefined}[]=[];let losing=true;
  const client={orders:{get:async()=>order(),pay:async(orderId:string,body:PayOrderRequest,options:RequestOptions)=>{
    sends.push({body:structuredClone(body),key:options.idempotencyKey});
    if(losing)throw new FlintError('local lost response',{code:'connection_error',outcome:'unknown',retry:'same_request'});
    return {order:{...order(0),payment_status:'paid'},order_payment_attempt:attempt('succeeded')};
  }}} as unknown as Flint;
  try{
    const row=record(store);const engine=new PaymentEngine(client,createAuth('local-fixture'),store);
    await paymentRetries(t,engine.start(row.checkout_ref,{...input(),credential:{kind:'payment_method_token',value:'pm_original'}}));
    losing=false;await engine.start(row.checkout_ref,{...input(1900),credential:{kind:'payment_method_token',value:'pm_new'}});
    assert.equal(sends.length,5);assert.ok(sends.every(send=>send.key===sends[0]!.key));assert.ok(sends.every(send=>JSON.stringify(send.body)===JSON.stringify(sends[0]!.body)));
    assert.equal(store.all('SELECT * FROM actions').length,1);
  }finally{store.close();}
});
for(const kind of ['resume','cancel'] as const)test(`unknown ${kind} remains recoverable while its known attempt is non-resumable`,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const store=new Store(':memory:');let losing=true;const keys:(string|undefined)[]=[];
  const current={...order(),active_payment_attempt:attempt('processing',false,'prior-attempt')};
  const send=async(options:RequestOptions)=>{keys.push(options.idempotencyKey);if(losing)throw new FlintError('local lost response',{code:'connection_error',outcome:'unknown',retry:'same_request'});return {order:current,order_payment_attempt:current.active_payment_attempt};};
  const client={orders:{get:async()=>current,pay:async(orderId:string,body:PayOrderRequest,options:RequestOptions)=>{assert.deepEqual(body,{action:'resume',order_payment_attempt_id:'prior-attempt'});return send(options);},cancelPaymentAttempt:async(orderId:string,attemptId:string,body:unknown,options:RequestOptions)=>{assert.equal(orderId,'example-order');assert.equal(attemptId,'prior-attempt');assert.deepEqual(body,{cancellation_reason:'abandoned'});return send(options);}}} as unknown as Flint;
  try{
    const row=record(store);const engine=new PaymentEngine(client,createAuth('local-fixture'),store);
    const job=engine.job(row,kind,kind==='resume'?{action:'resume',order_payment_attempt_id:'prior-attempt'}:{cancellation_reason:'abandoned'});
    const first=await paymentRetries(t,engine.execute(row,job,()=>{}));assert.equal(engine.next(first),'resume');assert.equal(engine.next(await engine.status(row.checkout_ref)),'resume');
    losing=false;assert.equal(engine.next(await engine.resume(row.checkout_ref)),'wait');assert.equal(keys.length,5);assert.ok(keys.every(key=>key===job.idempotency_key));
  }finally{store.close();}
});
for(const code of ['VERSION_CONFLICT','CONCURRENT_MODIFICATION','LIMIT_EXCEEDED'])test(`a ${code} refusal sends the buyer back to review the total, and nothing is charged`,async()=>{
  const store=new Store(':memory:');let sends=0;
  const client={orders:{get:async()=>order(),pay:async()=>{sends++;throw flintError(409,code,{},{retry:code==='CONCURRENT_MODIFICATION'?'same_request':code==='VERSION_CONFLICT'?'after_refresh':'none'});}}} as unknown as Flint;
  try{
    const row=record(store);const engine=new PaymentEngine(client,createAuth('local-fixture'),store);
    const result=await engine.start(row.checkout_ref,{...input(),credential:{kind:'payment_method_token',value:'pm_original'}});
    assert.equal(sends,1);assert.equal(result.totalChanged,true);assert.equal(result.unknown,false);assert.equal(engine.unresolved(engine.record(row.checkout_ref)),undefined);
  }finally{store.close();}
});
test('a known non-resumable active attempt clears the pay journal and stays read-only waiting',async()=>{
  const store=new Store(':memory:');let mutations=0;const current={...order(),active_payment_attempt:attempt('processing')};
  const client={orders:{get:async()=>current,getPaymentAttempt:async()=>current.active_payment_attempt,pay:async()=>{mutations++;throw new Error('a status read must not send a payment');}}} as unknown as Flint;
  try{
    const row=record(store);const engine=new PaymentEngine(client,createAuth('local-fixture'),store);engine.job(row,'pay',{action:'pay',payment_source:{credential_type:'stripe_payment_method',stripe:{payment_method:'pm_original'}}});
    const result=await engine.status(row.checkout_ref);assert.equal(result.unknown,false);assert.equal(engine.next(result),'wait');assert.equal(engine.unresolved(row),undefined);assert.equal(mutations,0);
  }finally{store.close();}
});


test('URL action refusal continues the holding attempt with Stripe and a journaled fallback key',async()=>{
  const store=new Store(':memory:');try{
    const row=record(store);let current=order();const sent:{body:PayOrderRequest;key?:string}[]=[];
    const client={orders:{get:async()=>current,getPaymentAttempt:async()=>current.active_payment_attempt,pay:async(_id:string,body:PayOrderRequest,options:RequestOptions)=>{
      sent.push({body,key:options.idempotencyKey});
      if(sent.length===1){current={...current,active_payment_attempt:{...attempt('requires_action',true),pending_actions:[]}};throw new FlintError('URL unsupported',{status:409,code:'ACTION_NOT_ALLOWED',outcome:'not_applied',retry:'none',error:{details:[{code:'ACTION_NOT_ALLOWED',message:'URL unsupported',reason:'provider_action_unsupported'}]}});}
      current={...current,payment_status:'paid',active_payment_attempt:attempt('succeeded')};
      return {order:current,order_payment_attempt:current.active_payment_attempt};
    }}} as unknown as Flint;
    const engine=new PaymentEngine(client,createAuth('fixture'),store);
    const job=engine.job(row,'pay',{action:'pay',client_action_type:'url',payment_source:{credential_type:'stripe_confirmation_token',stripe:{confirmation_token:'ctoken_example'}}});
    await engine.execute(row,job,()=>{});
    assert.equal(sent.length,2);assert.equal(sent[0]!.body.client_action_type,'url');
    assert.deepEqual(sent[1]!.body,{action:'resume',order_payment_attempt_id:current.active_payment_attempt!.order_payment_attempt_id,client_action_type:'stripe'});
    assert.equal(sent[1]!.key,sent[0]!.key+'-stripe');assert.equal('payment_source'in sent[1]!.body,false);
  }finally{store.close();}
});

for(const recover of ['status','pay'] as const)test(`Stripe fallback survives a read failure and recovers through ${recover}`,async()=>{
  const store=new Store(':memory:');try{
    const row=record(store);let current=order(),failRead=false;
    const sent:{body:PayOrderRequest;key?:string}[]=[];
    const client={orders:{get:async()=>{if(failRead){failRead=false;throw new Error('read failed after refusal');}return current;},getPaymentAttempt:async()=>current.active_payment_attempt,pay:async(_id:string,body:PayOrderRequest,options:RequestOptions)=>{
      sent.push({body,key:options.idempotencyKey});
      if(sent.length===1){
        current={...current,active_payment_attempt:{...attempt('requires_action',true),pending_actions:[]}};failRead=true;
        throw new FlintError('URL unsupported',{status:409,code:'ACTION_NOT_ALLOWED',outcome:'not_applied',retry:'none',error:{details:[{code:'ACTION_NOT_ALLOWED',message:'URL unsupported',reason:'provider_action_unsupported'}]}});
      }
      const pending={...attempt('requires_action',true),pending_actions:[{pending_action_id:'action_example',client_action:{type:'stripe',stripe:{publishable_key:'pk_example',payment_intent:{client_secret:'pi_example_secret',stripe_js_call:'handle_next_action'}}}}]} as unknown as OrderPaymentAttempt;
      current={...current,active_payment_attempt:pending};return {order:current,order_payment_attempt:pending};
    }}} as unknown as Flint;
    let engine=new PaymentEngine(client,createAuth('fixture'),store);
    const job=engine.job(row,'pay',{action:'pay',client_action_type:'url',payment_source:{credential_type:'stripe_confirmation_token',stripe:{confirmation_token:'ctoken_example'}}});
    await assert.rejects(()=>engine.execute(row,job,()=>{}),/read failed after refusal/);
    // A fresh engine sees the durable intent, and ordinary reconciliation cannot discard it.
    engine=new PaymentEngine(client,createAuth('fixture'),store);
    assert.equal((await engine.reconcile(engine.record(row.checkout_ref))).unknown,true);
    assert.ok(engine.unresolved(row)?.body);
    const result=recover==='status'?await engine.status(row.checkout_ref):await engine.start(row.checkout_ref,input());
    assert.equal(result.unknown,false);assert.equal(nextStep(result.attempt),'authenticate');
    assert.equal(projectClientAction(result.attempt?.pending_actions?.[0])?.type,'stripe');
    assert.equal(sent.length,2);
    assert.deepEqual(sent[1]!.body,{action:'resume',order_payment_attempt_id:result.attempt!.order_payment_attempt_id,client_action_type:'stripe'});
    assert.equal(sent[1]!.key,`${sent[0]!.key}-stripe`);
    assert.equal(engine.unresolved(row),undefined);
    await engine.start(row.checkout_ref,input());assert.equal(sent.length,2);
  }finally{store.close();}
});


test('a second provider refusal rejects the Stripe fallback instead of retrying it on later status reads',async()=>{
  const store=new Store(':memory:');try{
    const row=record(store);let calls=0;
    const current={...order(),active_payment_attempt:{...attempt('requires_action',true),pending_actions:[]}};
    const client={orders:{get:async()=>current,getPaymentAttempt:async()=>current.active_payment_attempt,pay:async()=>{
      calls++;throw new FlintError('Provider action unsupported',{status:409,code:'ACTION_NOT_ALLOWED',outcome:'not_applied',retry:'none',error:{details:[{code:'ACTION_NOT_ALLOWED',message:'Provider action unsupported',reason:'provider_action_unsupported'}]}});
    }}} as unknown as Flint;
    const engine=new PaymentEngine(client,createAuth('fixture'),store);
    const job=engine.job(row,'pay',{action:'pay',client_action_type:'url',payment_source:{credential_type:'stripe_confirmation_token',stripe:{confirmation_token:'ctoken_example'}}});
    await assert.rejects(()=>engine.execute(row,job,()=>{}),{code:'ACTION_NOT_ALLOWED'});
    assert.equal(calls,2);assert.equal(engine.unresolved(row),undefined);
    assert.equal(store.get<{status:string;body:string|null}>('SELECT status,body FROM actions WHERE action_id=?',job.action_id)?.status,'rejected');
    assert.equal(store.get<{body:string|null}>('SELECT body FROM actions WHERE action_id=?',job.action_id)?.body,null);
    await engine.status(row.checkout_ref);await engine.status(row.checkout_ref);assert.equal(calls,2);
  }finally{store.close();}
});
