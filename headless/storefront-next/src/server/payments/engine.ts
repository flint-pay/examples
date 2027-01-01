import type {Flint,ExpandedPaymentIntentSummary,Money,Order,OrderPaymentAttempt,PayOrderRequest,PaymentSourceCredential,OrderGiftCardAllocationAcceptance} from '@flintpay/sdk';
import {FlintError} from '@flintpay/sdk';
import {createHash} from 'node:crypto';
import type {Auth} from '../flint/auth.ts';
import {LocalError,condition,paymentUnknown,refusedPayment,sessionEnded} from '../flint/errors.ts';
import {Store} from '../store/db.ts';
import type {CheckoutRecord,ActionRecord} from '../store/db.ts';
import {moneyEqual,restoreAmount} from '../security/money.ts';
import {nextStep,attemptOpen} from './next-step.ts';

const TOTAL_CHANGED_CODES=['VERSION_CONFLICT','CONCURRENT_MODIFICATION','LIMIT_EXCEEDED'];
export type Credential={kind:'confirmation_token'|'payment_method_token'|'saved_payment_method';value:string};
export type CollectionKind='processor'|'settlement'|'setup'|'unavailable';
export type PayInput={credential?:Credential;approved_outstanding_money:Money;approved_order_version?:number;approved_gift_card_money?:Money;approved_collection_kind:CollectionKind;buyer_contact?:{email:string;phone?:string};save_payment_method?:boolean;save_payment_method_phone?:string};
// The checkout read lists intent IDs. The public payment-intent read identifies
// the selected option; project only its ID, status and option into the buyer state.
export type PaymentSourceRow=Pick<ExpandedPaymentIntentSummary,'payment_intent_id'|'status'>&{payment_source?:{type:string;card?:{brand?:string|null}|null}};
export type SourcedOrder=Omit<Order,'payment_intents'>&{payment_intents?:PaymentSourceRow[]};
export type PaymentResult={order:SourcedOrder;attempt?:OrderPaymentAttempt;unknown:boolean;totalChanged?:boolean};

export function collectionKind(order:SourcedOrder,kind:CheckoutRecord['kind']):CollectionKind{
  if(kind==='subscription'&&order.settlement_amounts.outstanding_money.amount===0)return order.setup_collection?.stripe?'setup':'unavailable';
  if(kind==='order'&&(order.settlement_amounts.outstanding_money.amount===0||order.gift_cards?.length&&order.gift_card_estimate?.can_pay&&order.gift_card_estimate.processor_money.amount===0))return 'settlement';
  return order.payment_collection?.stripe?'processor':'unavailable';
}
export function approvalMatches(order:Order,kind:CheckoutRecord['kind'],input:PayInput):boolean{
  if(!input.approved_outstanding_money||!moneyEqual(order.settlement_amounts.outstanding_money,input.approved_outstanding_money)||collectionKind(order,kind)!==input.approved_collection_kind)return false;
  if(order.gift_cards?.length&&(!order.gift_card_estimate?.can_pay||input.approved_order_version!==order.version||!input.approved_gift_card_money||!moneyEqual(input.approved_gift_card_money,order.gift_card_estimate.gift_card_money)))return false;
  return true;
}

export function acceptedAllocation(order:Order):OrderGiftCardAllocationAcceptance|undefined {
  const estimate=order.gift_card_estimate;
  if(!order.gift_cards?.length)return undefined;
  if(!estimate?.can_pay||estimate.gift_card_money.currency!=='USD'||estimate.processor_money.currency!=='USD'||estimate.gift_cards.some(card=>card.amount_money.currency!=='USD'))throw new LocalError('GIFT_CARD_ALLOCATION_CHANGED',409);
  const {order_version,gift_card_money,processor_money,gift_cards}=estimate;
  return {order_version,gift_card_money,processor_money,gift_cards};
}
// A signup order can read paid shortly before Flint attaches its subscription.
// The subscription ID, not the payment status, shows that signup finished.
export function paymentComplete(order:SourcedOrder):boolean{
  return order.payment_status==='paid'&&(!order.subscription_plan_id||!!order.subscription_id);
}
export function resolvesJob(job:ActionRecord,order:SourcedOrder,attempt:OrderPaymentAttempt|undefined):boolean{
  if(stripeFallbackRequired(job))return false;
  return paymentComplete(order)||job.kind==='pay'&&!!order.active_payment_attempt||job.kind!=='pay'&&attempt?.order_payment_attempt_id===job.attempt_id&&!attemptOpen(attempt);
}

// Both the unresolved intent and the prepared Stripe request must be sent before
// a read of the holding attempt can complete this journal entry.
function stripeFallbackRequired(job:ActionRecord):boolean{
  if(!job.body)return false;
  const body=JSON.parse(job.body) as {stripe_fallback?:PayOrderRequest;client_action_type?:string};
  return !!body.stripe_fallback||body.client_action_type==='stripe';
}

export class PaymentEngine {
  client:Flint;auth:Auth;store:Store;
  constructor(client:Flint,auth:Auth,store:Store){this.client=client;this.auth=auth;this.store=store;}
  record(ref:string):CheckoutRecord{const record=this.store.get<CheckoutRecord>('SELECT * FROM checkouts WHERE checkout_ref=?',ref);if(!record?.order_id)throw new LocalError('NOT_FOUND',404);return record;}
  resource(record:CheckoutRecord):string{return `order:${record.order_id}`;}
  async read(record:CheckoutRecord):Promise<Order>{
    if(!record.checkout_auth_token)return this.client.orders.get(record.order_id!,undefined,this.auth.merchant());
    try{return await this.client.orders.get(record.order_id!,undefined,this.auth.checkout(record));}
    catch(error){if(!sessionEnded(error))throw error;return this.client.orders.get(record.order_id!,undefined,this.auth.merchant());}
  }
  // Fills in each payment intent's source type, which the page and next-step need to tell Affirm and ACH
  // payments apart. A failed lookup leaves the order as the session read returned it.
  async withPaymentSources(record:CheckoutRecord,order:Order):Promise<SourcedOrder>{
    if(!record.order_id||!order.payment_intent_ids?.length)return order;
    try{
      const rows:PaymentSourceRow[]=[];
      for(const id of order.payment_intent_ids){
        const intent=await this.client.paymentIntents.get(id,undefined,this.auth.merchant());
        if(intent.payment_intent_id!==id||intent.order_id!==record.order_id)return order;
        const type=intent.selected_payment_option;
        const brand=intent.payment_source?.card?.brand;
        rows.push({payment_intent_id:id,status:intent.status,...typeof type==='string'?{payment_source:{type,...typeof brand==='string'?{card:{brand}}:{}}}:{}});
      }
      return {...order,payment_intents:rows};
    }catch(error){
      const code=error&&typeof error==='object'&&'code'in error?String(error.code):'';
      console.warn(JSON.stringify({event:'payment_source_lookup_failed',code:/^[A-Z0-9_]{1,64}$/.test(code)?code:'UNKNOWN'}));
      return order;
    }
  }
  unresolved(record:CheckoutRecord):ActionRecord|undefined{return this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind IN ('pay','resume','cancel') AND status IN ('pending','unknown')",this.resource(record));}
  job(record:CheckoutRecord,kind:'pay'|'resume'|'cancel',body:PayOrderRequest|{cancellation_reason:'abandoned'},fixedKey?:string):ActionRecord {
    return this.store.transaction(()=>{
      const pending=this.unresolved(record);if(pending)return pending;
      const json=JSON.stringify(body);const hash=createHash('sha256').update(json).digest('hex');
      if(fixedKey){const existing=this.store.get<ActionRecord>('SELECT * FROM actions WHERE idempotency_key=?',fixedKey);if(existing){if(existing.body_hash!==hash)throw new LocalError('ACTION_BODY_MISMATCH',409);return existing;}}
      const field=kind==='resume'?'resume_seq':'pay_seq';
      this.store.run(`UPDATE checkouts SET ${field}=${field}+1 WHERE checkout_ref=?`,record.checkout_ref);
      const fresh=this.record(record.checkout_ref);const seq=kind==='resume'?fresh.resume_seq:fresh.pay_seq;
      const key=fixedKey??`${kind}-${record.checkout_ref}-${seq}`;
      const existing=this.store.get<ActionRecord>('SELECT * FROM actions WHERE idempotency_key=?',key);
      if(existing){if(existing.body_hash!==hash)throw new LocalError('ACTION_BODY_MISMATCH',409);return existing;}
      this.store.run('INSERT INTO actions(action_id,resource,kind,idempotency_key,body,body_hash,attempt_id,created_at) VALUES(?,?,?,?,?,?,?,?)',key,this.resource(record),kind,key,json,hash,kind==='pay'?null:record.last_attempt_id,Date.now());
      if(kind==='pay'){this.store.run('UPDATE checkouts SET last_attempt_id=NULL WHERE checkout_ref=?',record.checkout_ref);record.last_attempt_id=null;}
      return this.store.get<ActionRecord>('SELECT * FROM actions WHERE action_id=?',key)!;
    });
  }
  complete(job:ActionRecord,attempt:OrderPaymentAttempt|undefined){
    this.store.run("UPDATE actions SET status='succeeded',attempt_id=?,body=NULL WHERE action_id=?",attempt?.order_payment_attempt_id??null,job.action_id);
  }
  async attempt(record:CheckoutRecord,order:Order,managedRead=false):Promise<OrderPaymentAttempt|undefined>{
    // An order read leaves URL actions out of its active attempt; only an explicit attempt read carries them.
    const active=order.active_payment_attempt;
    if(active&&active.status!=='requires_action')return active;
    const id=active?.order_payment_attempt_id??record.last_attempt_id;
    if(!id)return undefined;
    if(!record.checkout_auth_token||managedRead)return this.client.orders.getPaymentAttempt(record.order_id!,id,undefined,this.auth.merchant());
    try{return await this.client.orders.getPaymentAttempt(record.order_id!,id,undefined,this.auth.checkout(record));}
    catch(error){if(!sessionEnded(error))throw error;return this.client.orders.getPaymentAttempt(record.order_id!,id,undefined,this.auth.merchant());}
  }
  remember(record:CheckoutRecord,attempt:OrderPaymentAttempt|undefined){
    if(attempt)this.store.run('UPDATE checkouts SET last_attempt_id=?,updated_at=? WHERE checkout_ref=?',attempt.order_payment_attempt_id,Date.now(),record.checkout_ref);
  }
  async execute(record:CheckoutRecord,job:ActionRecord,assertOwnership:()=>void):Promise<PaymentResult>{
    if(job.status==='succeeded'||job.status==='rejected')return this.reconcile(record);
    if(!job.body)throw new LocalError('UNKNOWN_PAYMENT_OUTCOME',409);
    let lost=job.status==='unknown';
    for(let retry=0;retry<4;retry++){
      assertOwnership();
      const saved=JSON.parse(job.body!,restoreAmount) as {stripe_fallback?:PayOrderRequest};
      if(saved.stripe_fallback){
        const order=await this.read(record),attempt=await this.attempt(record,order);
        const body:PayOrderRequest=attemptOpen(attempt)
          ?{action:'resume',order_payment_attempt_id:attempt!.order_payment_attempt_id,client_action_type:'stripe'}
          :{...saved.stripe_fallback,client_action_type:'stripe'};
        assertOwnership();
        const json=JSON.stringify(body),attemptId=attempt?.order_payment_attempt_id??null;
        this.store.run('UPDATE actions SET body=?,body_hash=?,attempt_id=? WHERE action_id=?',json,createHash('sha256').update(json).digest('hex'),attemptId,job.action_id);
        job={...job,body:json,attempt_id:attemptId};
      }
      try{
        const response=job.kind==='cancel'
          ? await this.client.orders.cancelPaymentAttempt(record.order_id!,job.attempt_id!,JSON.parse(job.body!,restoreAmount) as {cancellation_reason:'abandoned'},this.auth.checkout(record,job.idempotency_key))
          : await this.client.orders.pay(record.order_id!,JSON.parse(job.body!,restoreAmount) as PayOrderRequest,this.auth.checkout(record,job.idempotency_key));
        if(response?.order?.order_id!==record.order_id){
          this.store.run("UPDATE actions SET status='unknown' WHERE action_id=?",job.action_id);
          break;
        }
        this.complete(job,response.order_payment_attempt);this.remember(record,response.order_payment_attempt);
        return {order:response.order,attempt:response.order_payment_attempt,unknown:false};
      }catch(error){
        if(job.kind!=='cancel'&&error instanceof FlintError&&error.outcome==='not_applied'&&error.code==='ACTION_NOT_ALLOWED'&&error.details.some(detail=>detail?.reason==='provider_action_unsupported')){
          const original=JSON.parse(job.body!,restoreAmount) as PayOrderRequest;
          if(original.client_action_type==='stripe'){
            // Stripe was the final fallback. A definite refusal must not be retried by every status read.
            this.store.run("UPDATE actions SET status='rejected',body=NULL WHERE action_id=?",job.action_id);
            throw error;
          }
          // Persist the fallback before reads, which may fail after Flint has
          // attached the original credential to a holding attempt.
          assertOwnership();
          const json=JSON.stringify({stripe_fallback:original}),key=`${job.idempotency_key}-stripe`;
          this.store.run('UPDATE actions SET body=?,body_hash=?,idempotency_key=? WHERE action_id=?',json,createHash('sha256').update(json).digest('hex'),key,job.action_id);
          job={...job,body:json,idempotency_key:key};
          continue;
        }
        if(!paymentUnknown(error)){
          if(error instanceof FlintError&&[401,403].includes(error.status??0)){this.store.run("UPDATE actions SET status='unknown' WHERE action_id=?",job.action_id);return this.reconcile(record);}
          this.store.run("UPDATE actions SET status='rejected',body=NULL WHERE action_id=?",job.action_id);
          if(['ORDER_PAYMENT_ATTEMPT_ACTIVE','PAYMENT_ATTEMPT_STILL_PROCESSING','PAYMENT_ATTEMPT_NOT_RESUMABLE'].includes(String(condition(error,'payment'))))return this.reconcile(record);
          throw error;
        }
        if(refusedPayment(error,lost)){
          // Read before closing the payment: the order shows one that went through or is still running.
          const result=await this.reconcile(record);
          if(!result.unknown)return result;
          this.store.run("UPDATE actions SET status='rejected',body=NULL WHERE action_id=?",job.action_id);
          if(attemptOpen(result.attempt))return {...result,unknown:false};
          throw error;
        }
        lost=true;
        this.store.run("UPDATE actions SET status='unknown' WHERE action_id=?",job.action_id);
        if(error instanceof FlintError&&error.retry!=='same_request')break;
        if(retry<3)await new Promise(resolve=>setTimeout(resolve,[500,1000,2000][retry]));
      }
    }
    return this.reconcile(record);
  }
  async reconcile(record:CheckoutRecord):Promise<PaymentResult>{
    const order=await this.read(record);const attempt=await this.attempt(record,order);
    return this.observe(record,order,attempt);
  }
  observe(record:CheckoutRecord,order:SourcedOrder,attempt:OrderPaymentAttempt|undefined):PaymentResult{
    this.remember(record,attempt);
    const pending=this.unresolved(record);
    if(pending&&resolvesJob(pending,order,attempt))this.complete(pending,attempt);
    return {order,attempt,unknown:!!this.unresolved(record)};
  }
  async start(ref:string,input:PayInput):Promise<PaymentResult>{
    const initial=this.record(ref);
    return this.store.locked(this.resource(initial),async assertOwnership=>{
      const record=this.record(ref);const pending=this.unresolved(record);
      if(pending)return this.execute(record,pending,assertOwnership);
      if(this.store.get("SELECT action_id FROM actions WHERE resource=? AND kind NOT IN ('pay','resume','cancel') AND status IN ('pending','unknown')",this.resource(record)))throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
      if(record.cart_dirty)throw new LocalError('CART_RECONCILIATION_REQUIRED',409);
      const order=await this.read(record);
      if(paymentComplete(order)||order.subscription_plan_id&&order.payment_status==='paid'&&order.status==='closed')return {order,attempt:await this.attempt(record,order),unknown:false};
      if(attemptOpen(order.active_payment_attempt)){this.remember(record,order.active_payment_attempt);return {order,attempt:order.active_payment_attempt,unknown:false};}
      if(!approvalMatches(order,record.kind,input))return {order,unknown:false,totalChanged:true};
      if(collectionKind(order,record.kind)==='unavailable')throw new LocalError('PAYMENTS_UNAVAILABLE',503);
      const allocation=acceptedAllocation(order);
      const processorAmount=allocation?.processor_money.amount??order.settlement_amounts.outstanding_money.amount;
      let body:PayOrderRequest;
      if(record.kind==='subscription'&&order.settlement_amounts.outstanding_money.amount===0){
        if(input.credential?.kind!=='payment_method_token')throw new LocalError('SETUP_PAYMENT_SOURCE_REQUIRED');
        body={action:'setup',client_action_type:'url',setup_payment_source:{credential_type:'stripe_payment_method',stripe:{payment_method:input.credential.value}},expected_outstanding_money:input.approved_outstanding_money,buyer_contact:input.buyer_contact};
      }else{
        let source: PaymentSourceCredential|undefined;
        if(processorAmount>0){
          if(!input.credential)throw new LocalError('PAYMENT_SOURCE_REQUIRED');
          if(input.credential.kind==='saved_payment_method'){
            const methods=await this.client.paymentMethods.list({status:['active']},this.auth.checkout(record));
            if(!methods.data.some(method=>method.payment_method_id===input.credential!.value))throw new LocalError('PAYMENT_SOURCE_UNAVAILABLE');
            source={credential_type:'payment_method',payment_method_id:input.credential.value};
          }else if(input.credential.kind==='confirmation_token'){
            if(!input.credential.value.startsWith('ctoken_'))throw new LocalError('PAYMENT_SOURCE_REQUIRED');
            source={credential_type:'stripe_confirmation_token',stripe:{confirmation_token:input.credential.value}};
          }else{
            if(!input.credential.value.startsWith('pm_'))throw new LocalError('PAYMENT_SOURCE_REQUIRED');
            source={credential_type:'stripe_payment_method',stripe:{payment_method:input.credential.value}};
          }
        }
        body={action:'pay',client_action_type:'url',payment_source:source,expected_outstanding_money:input.approved_outstanding_money,accepted_gift_card_allocation:allocation,buyer_contact:input.buyer_contact,
          ...(source?{save_payment_method:input.save_payment_method,save_payment_method_phone:input.save_payment_method_phone}:{})};
      }
      const job=this.job(record,'pay',body);
      try{return await this.execute(record,job,assertOwnership);}
      catch(error){
        // A stale order version, a stale gift card allocation (VERSION_CONFLICT), a lost write race (CONCURRENT_MODIFICATION) and gift card value that cannot cover the payment (LIMIT_EXCEEDED) all send the buyer back to review the total.
        if(error instanceof FlintError&&TOTAL_CHANGED_CODES.includes(error.code))return {order:await this.read(record),unknown:false,totalChanged:true};
        if(condition(error,'payment')!=='PAYMENT_LEG_SELECTION_REQUIRED'||body.action!=='pay'||!body.payment_source)throw error;
        const fresh=await this.read(record);const selectable=fresh.payment_collection?.stripe?.elements?.selectable_payment_intents;
        if(!approvalMatches(fresh,record.kind,input))return {order:fresh,unknown:false,totalChanged:true};
        if(selectable?.length!==1)throw new LocalError('PAYMENT_LEG_SELECTION_REQUIRED',409);
        const {payment_source,...approved}=body;
        const retryBody:PayOrderRequest={...approved,action:'confirm_payment_intents',payment_intents:[{payment_intent_id:selectable[0]!.payment_intent_id,payment_source}]};
        return this.execute(record,this.job(record,'pay',retryBody),assertOwnership);
      }
    });
  }
  async resume(ref:string,fromReturn=false):Promise<PaymentResult>{
    const initial=this.record(ref);
    return this.store.locked(this.resource(initial),async assertOwnership=>{
      const record=this.record(ref);const pending=this.unresolved(record);
      if(pending)return this.execute(record,pending,assertOwnership);
      const current=await this.reconcile(record);
      if(!current.attempt?.is_resumable)return current;
      record.last_attempt_id=current.attempt.order_payment_attempt_id;
      const body:PayOrderRequest={action:'resume',order_payment_attempt_id:current.attempt.order_payment_attempt_id};
      const fixed=fromReturn?`resume-return-${current.attempt.order_payment_attempt_id}-${current.attempt.pending_actions?.map(action=>action.pending_action_id).join('.')??'none'}`:undefined;
      return this.execute(record,this.job(record,'resume',body,fixed),assertOwnership);
    });
  }
  async cancel(ref:string):Promise<PaymentResult>{
    const initial=this.record(ref);
    return this.store.locked(this.resource(initial),async assertOwnership=>{
      const record=this.record(ref);const pending=this.unresolved(record);
      if(pending)return this.execute(record,pending,assertOwnership);
      const current=await this.reconcile(record);
      if(!current.attempt||!attemptOpen(current.attempt))return current;
      record.last_attempt_id=current.attempt.order_payment_attempt_id;
      return this.execute(record,this.job(record,'cancel',{cancellation_reason:'abandoned'},`cancel-${record.last_attempt_id}`),assertOwnership);
    });
  }
  async recoverStripeFallback(record:CheckoutRecord,assertOwnership:()=>void):Promise<PaymentResult|undefined>{
    const pending=this.unresolved(record);
    if(pending&&stripeFallbackRequired(pending))return this.execute(record,pending,assertOwnership);
  }
  async status(ref:string):Promise<PaymentResult>{
    const initial=this.record(ref);
    return this.store.locked(this.resource(initial),async assertOwnership=>{
      const record=this.record(ref);
      return await this.recoverStripeFallback(record,assertOwnership)??this.reconcile(record);
    });
  }
  next(result:PaymentResult){
    if(result.unknown)return 'resume';
    if(paymentComplete(result.order))return 'done';
    const next=nextStep(result.attempt,result.order);
    if(result.order.subscription_plan_id&&!result.order.subscription_id&&(next==='done'||result.order.payment_status==='paid'&&result.order.status==='closed'))return 'wait';
    return next;
  }
}
