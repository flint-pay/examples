import type {Client,Order,CheckoutSession,DeliveryQuoteChoiceGroupResource,Address,DeliveryPickupAvailabilityLocationResource,DeliveryAddressRequestInput,DeliveryBuyerLocationRequestInput,OrderTaxLocationFullAddressRequestInput,Subscription} from '@flintpay/node';
import {createHash} from 'node:crypto';
import {TIP_PERCENTS} from '../../shared/checkout-logic.ts';
import type {Auth} from './auth.ts';
import {LocalError,unknownOutcome,appError,condition,sessionEnded} from './errors.ts';
import {SdkError,errors} from '@flintpay/node';
import {challengeFromError,confirmWithSession,newChallengeId,sessionTag,applyWithProof} from './gift-challenge.ts';
import type {GiftChallengeView} from '../../shared/types.ts';
import {logGiftChallenge,logLaunchInvalid} from '../security/log.ts';
import {buyerSafe,safeOrder,safeSession,safeAttempt} from './projection.ts';
import {Store} from '../store/db.ts';
import type {CheckoutRecord,ActionRecord,GiftChallengeRecord} from '../store/db.ts';
import {IdentityStore,randomReference} from '../identity/index.ts';
import type {User,Session} from '../identity/index.ts';
import {Carts} from '../store/cart.ts';
import type {Cart,CartLine} from '../store/cart.ts';
import type {Config} from '../config.ts';
import {PaymentEngine,collectionKind,paymentComplete} from '../payments/engine.ts';
import type {PaymentResult,SourcedOrder} from '../payments/engine.ts';
import {attemptOpen} from '../payments/next-step.ts';

export type Quote={delivery_quote_id:string;choice_groups:DeliveryQuoteChoiceGroupResource[];expires_at:string;input_requirements:unknown[];buyer_reasons?:string[];status:string};
export type PickupPreviewLocation={location_id:string;name:string;address?:Address;distance_meters?:number;delivery_method_ids:string[]};
export type PickupPreview={postal_code:string;country:string;evaluated_at:string;locations:PickupPreviewLocation[]};
export type Details={name?:string;contact?:{email?:string|null;phone?:string|null};billing_address?:OrderTaxLocationFullAddressRequestInput;customer_billing_address?:OrderTaxLocationFullAddressRequestInput;delivery_quote?:Quote;delivery_selection?:{delivery_selection_id?:string;[key:string]:unknown};pickup_preview?:PickupPreview;quote_basis?:{selection_id:string|null};quote_input?:{destination_address?:DeliveryAddressRequestInput;buyer_location?:DeliveryBuyerLocationRequestInput;pickup_location_id?:string};verification?:{customer_verification_id:string;status:string;purpose?:string;channel?:string;email?:string;phone_last_digits?:string;requested_email?:string};receipt_sent_at?:number;gift_origin_replaced_at?:number;
  /** The email the buyer confirmed with an emailed code in this checkout session. Its credential can spend their points. */
  identified?:{email:string|null;checkout_session_id:string};
  /** The last points estimate the buyer saw, for the confirmation page: a paid order has no estimate. */
  loyalty_estimate?:number;
  /** A reward is on the order that the confirmed checkout credential applied. Only that credential can pay with it. */
  checkout_reward?:boolean;
  /**
   * The last payment asked Flint to keep the card until the buyer confirms it after paying: it gave a mobile number,
   * or the checkout needed an emailed code to save. The confirmation waits for the card until Flint has recorded it.
   */
  awaiting_card_save?:boolean};
/**
 * Saves the buyer's contact in the app's copy. A code step belongs to the email it was sent for, so a new email drops
 * it: the buyer is asked again for the new one, or pays without a code when it needs none.
 */
export function applyContact(details:Details,contact:{email?:string|null;phone?:string|null},name?:string):void{
  const sentFor=details.verification?.requested_email??details.contact?.email??null;
  const changed=(value:string|null|undefined)=>(value??'').trim().toLowerCase()!==(sentFor??'').trim().toLowerCase();
  if(contact.email!==undefined&&details.verification&&details.verification.purpose!=='confirm_saved_payment_method'&&changed(contact.email))delete details.verification;
  details.contact={...details.contact,...contact};
  if(name!==undefined)details.name=name;
}
export type ReadCheckout={record:CheckoutRecord;session:CheckoutSession;order:SourcedOrder;result:PaymentResult};
export type MutationContext={order_version?:number;delivery_selection_id:string|null;delivery_quote_id?:string;customer_verification_id?:string};
const displayNotices=new Set(['reward_released','reward_released_signed_in','checkout_refreshed','delivery_released','total_changed','gift_card_changed','affirm_incomplete','payment_action_incomplete','trial_not_started','signed_in_mid_checkout','delivery_requoted','reward_delivery_released']);

const bodyHash=(body:unknown)=>createHash('sha256').update(JSON.stringify(body)).digest('hex');

export function pickupLocations(preview?:PickupPreview){
  return preview?.locations.map((location,index)=>({delivery_option_id:location.location_id,delivery_method_id:location.delivery_method_ids[0]!,name:location.name,type:'pickup',amount_money:null,delivery_choice_group_id:'pickup_locations',availability_status:'ready',display_position:index,distance_meters:location.distance_meters,pickup:{location:{location_id:location.location_id,name:location.name,address:location.address}}}));
}
/** Which notice a reward release leaves: the checkout restarted, or the buyer signed in. */
type ReleaseNotice='reward_released'|'reward_released_signed_in';
type ReleaseJournal={order_discount_ids:string[];notice:ReleaseNotice|null};
type CheckoutSessionCreateInput=Parameters<Client['checkoutSessions']['create']>[0];
export class Checkouts {
  client:Client;auth:Auth;store:Store;identity:IdentityStore;config:Config;sandboxId:string;carts:Carts;payments:PaymentEngine;
  constructor(client:Client,auth:Auth,store:Store,identity:IdentityStore,config:Config,sandboxId:string,carts:Carts,payments:PaymentEngine){Object.assign(this,{client,auth,store,identity,config,sandboxId,carts,payments});this.client=client;this.auth=auth;this.store=store;this.identity=identity;this.config=config;this.sandboxId=sandboxId;this.carts=carts;this.payments=payments;}
  record(ref:string):CheckoutRecord{const row=this.store.get<CheckoutRecord>('SELECT * FROM checkouts WHERE checkout_ref=?',ref);if(!row)throw new LocalError('NOT_FOUND',404);return row;}
  owned(ref:string,session:Session,user?:User):CheckoutRecord{
    const row=this.record(ref);
    if(row.session_hash!==session.session_hash&&(!user||row.user_id!==user.user_id))throw new LocalError('NOT_FOUND',404);
    return row;
  }
  details(record:CheckoutRecord):Details{return JSON.parse(record.details) as Details;}
  /**
   * Notes whether a payment saves a card that waits for the buyer to confirm it after paying, so the confirmation
   * knows to wait for it: Flint records the card seconds after the payment succeeds, outside the payment itself.
   */
  rememberCardSave(before:ReadCheckout,input:{save_payment_method?:boolean;save_payment_method_phone?:string}){
    const record=this.record(before.record.checkout_ref),details=this.details(record);
    const pending=input.save_payment_method===true&&(Boolean(input.save_payment_method_phone)||before.session.save_payment_method_requires_verification===true);
    if(pending===Boolean(details.awaiting_card_save))return;
    if(pending)details.awaiting_card_save=true;else delete details.awaiting_card_save;
    this.saveDetails(record,details);
  }
  saveDetails(record:CheckoutRecord,details:Details){this.store.run('UPDATE checkouts SET details=?,updated_at=? WHERE checkout_ref=?',JSON.stringify(details),Date.now(),record.checkout_ref);record.details=JSON.stringify(details);}
  notice(record:CheckoutRecord,key:string){
    this.store.transaction(()=>{const keys=JSON.parse(this.record(record.checkout_ref).flash) as string[];if(!keys.includes(key))keys.push(key);record.flash=JSON.stringify(keys);this.store.run('UPDATE checkouts SET flash=? WHERE checkout_ref=?',record.flash,record.checkout_ref);});
  }
  displayNotices(record:CheckoutRecord):string[]{return (JSON.parse(record.flash) as string[]).filter(key=>displayNotices.has(key));}
  consumeNotices(record:CheckoutRecord,shown:readonly string[]){
    const consumed=new Set(shown.filter(key=>displayNotices.has(key)));if(!consumed.size)return;
    this.store.transaction(()=>{
      const current=this.record(record.checkout_ref);const remaining=(JSON.parse(current.flash) as string[]).filter(key=>!consumed.has(key));
      record.flash=JSON.stringify(remaining);this.store.run('UPDATE checkouts SET flash=? WHERE checkout_ref=?',record.flash,record.checkout_ref);
    });
  }
  async action<T>(record:CheckoutRecord,kind:string,body:unknown,call:(key:string)=>Promise<T>,fixedKey?:string,classifyError?:(error:unknown)=>'challenge'|undefined,resource=`order:${record.order_id??record.checkout_ref}`):Promise<T>{
    const hash=bodyHash(body);
    let row=fixedKey?this.store.get<ActionRecord>('SELECT * FROM actions WHERE idempotency_key=?',fixedKey):this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind=? AND status IN ('pending','unknown')",resource,kind);
    if(row&&row.body_hash!==hash)throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
    if(!row){const key=fixedKey??`${kind}-${record.checkout_ref}-${randomReference('')}`;this.store.run('INSERT INTO actions(action_id,resource,kind,idempotency_key,body,body_hash,created_at) VALUES(?,?,?,?,?,?,?)',key,resource,kind,key,JSON.stringify(body),hash,Date.now());row=this.store.get<ActionRecord>('SELECT * FROM actions WHERE action_id=?',key)!;}
    try{const response=await call(row.idempotency_key);this.store.run("UPDATE actions SET status='succeeded' WHERE action_id=?",row.action_id);return response;}
    catch(error){
      // Flint returns this before confirming the code, and keeps the verification open for another try.
      const verificationRejected=kind==='checkout_verification_confirm'&&error instanceof SdkError&&error instanceof errors.ServerError&&error.outcome==='response'&&error.status===503&&condition(error,'verification')==='CUSTOMER_VERIFICATION_UNAVAILABLE';
      const uncertain=!verificationRejected&&(error instanceof SdkError?error.outcome!=='not_sent'&&(unknownOutcome(error)||error.outcome!=='response'||[401,403].includes(error.status??0)):!(error instanceof LocalError));
      this.store.run('UPDATE actions SET status=? WHERE action_id=?',classifyError?.(error)??(uncertain?'unknown':'rejected'),row.action_id);throw error;
    }
  }
  async launch(record:CheckoutRecord,customerId?:string,replaceCurrent=true):Promise<CheckoutRecord>{
    // An order session acts for the order's customer, so only a plan signup names the customer here.
    const common={surface:'headless' as const,page_origin:this.config.appOrigin,buyer_fields:{require_email:true as const},expires_in_seconds:this.config.checkoutTtl,payment_return_url:`${this.config.appOrigin}/checkout/${record.checkout_ref}/return`,external_reference_id:record.checkout_ref} satisfies Partial<CheckoutSessionCreateInput>;
    // Tips are offered on pickup orders. The checkout credential can set only the tips the session offers, and tipping
    // is off by default, so the session names the presets the page shows instead of inheriting the business's settings.
    const tip={enabled:true,tip_percent_options:[...TIP_PERCENTS],custom_tip_enabled:true};
    const freshInput=record.order_id?{...common,type:'order' as const,order_id:record.order_id,tip,...(replaceCurrent&&record.checkout_session_id?{replace_checkout_session_id:record.checkout_session_id}:{})}:{...common,type:'subscription_plan' as const,subscription_plan_id:record.subscription_plan_id!,...(customerId?{customer_id:customerId}:{})};
    const previous=this.store.get<ActionRecord>('SELECT * FROM actions WHERE idempotency_key=?',`session-${record.checkout_ref}-${record.generation}`);
    const input=previous?.body?JSON.parse(previous.body) as typeof freshInput:freshInput;
    const launched=await this.action(record,'session_create',input,key=>this.client.checkoutSessions.create(input,this.auth.merchant(key)),`session-${record.checkout_ref}-${record.generation}`);
    if(input.page_origin&&launched.page_origin!==input.page_origin){logLaunchInvalid('page_origin_mismatch');throw new LocalError('CHECKOUT_LAUNCH_INVALID',503);}
    const checkoutAuthToken=launched.checkout_auth_token;
    if(!checkoutAuthToken){logLaunchInvalid('credential_missing');throw new LocalError('CHECKOUT_LAUNCH_INVALID',503);}
    // The new session starts without the buyer's saved contact, so journal its restoration in the same step that stops flagging replacement.
    this.store.transaction(()=>{
      this.store.run('UPDATE checkouts SET order_id=?,checkout_session_id=?,checkout_auth_token=?,needs_replacement=0,updated_at=? WHERE checkout_ref=?',launched.order_id??record.order_id,launched.checkout_session_id,checkoutAuthToken,Date.now(),record.checkout_ref);
      const current=this.record(record.checkout_ref),saved=this.details(current).contact??{},resource=`order:${current.order_id??current.checkout_ref}`,key=`contact-restore-${current.checkout_ref}-${current.generation}`;
      const buyer_contact:{email?:string|null;phone?:string|null}={};
      if(saved.email!==undefined)buyer_contact.email=saved.email;if(saved.phone!==undefined)buyer_contact.phone=saved.phone;
      this.store.run("UPDATE actions SET status='rejected' WHERE resource=? AND kind='contact_restore' AND status IN ('pending','unknown') AND idempotency_key<>?",resource,key);
      if(Object.keys(buyer_contact).length)this.store.run('INSERT OR IGNORE INTO actions(action_id,resource,kind,idempotency_key,body,body_hash,created_at) VALUES(?,?,?,?,?,?,?)',key,resource,'contact_restore',key,JSON.stringify({buyer_contact}),bodyHash({buyer_contact}),Date.now());
    });
    return this.record(record.checkout_ref);
  }
  /** Replays the journaled contact restoration for the current session under its original key until the outcome is known; true when it was applied. */
  async restoreContact(record:CheckoutRecord):Promise<boolean>{
    const row=this.store.get<ActionRecord>("SELECT * FROM actions WHERE idempotency_key=? AND status IN ('pending','unknown')",`contact-restore-${record.checkout_ref}-${record.generation}`);
    if(!row?.body)return false;
    const body=JSON.parse(row.body) as {buyer_contact:{email?:string|null;phone?:string|null}};
    try{await this.action(record,'contact_restore',body,key=>this.client.checkoutSessions.update(record.checkout_session_id!,body,this.auth.checkout(record,key)),row.idempotency_key);return true;}
    catch(error){
      // An ended session is replaced by the read that follows, and that launch journals a fresh restoration.
      if(sessionEnded(error))return false;
      throw error;
    }
  }
  async start(cart:Cart,session:Session,user?:User):Promise<CheckoutRecord>{
    return this.store.locked(`cart:${cart.cart_id}`,async()=>{
      let record=this.store.get<CheckoutRecord>("SELECT * FROM checkouts WHERE cart_id=? AND status='open' ORDER BY created_at DESC LIMIT 1",cart.cart_id);
      if(record){if(!record.checkout_auth_token)record=await this.finishStart(record,cart,user);if(record.cart_dirty)record=(await this.read(record.checkout_ref,user)).record;return record;}
      if(!this.carts.lines(cart).length)throw new LocalError('CART_EMPTY');
      const ref=randomReference('chk_');this.store.run('INSERT INTO checkouts(checkout_ref,cart_id,session_hash,user_id,kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',ref,cart.cart_id,session.session_hash,user?.user_id??null,'order',Date.now(),Date.now());
      record=this.record(ref);return this.finishStart(record,cart,user);
    });
  }
  async finishStart(record:CheckoutRecord,cart:Cart,user?:User):Promise<CheckoutRecord>{
    const bound=this.identity.isBound(user,this.sandboxId)?user.flint_customer_id!:undefined;
    if(!record.order_id){
      const freshInput={line_items:this.carts.lines(cart).map(line=>({type:'variant' as const,variant_id:line.variant_id,quantity:line.quantity})),...(bound?{customer_id:bound}:{}),external_reference_id:record.checkout_ref,metadata:{example_checkout_ref:record.checkout_ref}};
      const previous=this.store.get<ActionRecord>('SELECT * FROM actions WHERE idempotency_key=?',`order-${record.checkout_ref}`);
      const input=previous?.body?JSON.parse(previous.body) as typeof freshInput:freshInput;
      const order=await this.action(record,'order_create',input,key=>this.client.orders.create(input,this.auth.merchant(key)),`order-${record.checkout_ref}`);
      this.store.run('UPDATE checkouts SET order_id=? WHERE checkout_ref=?',order.order_id,record.checkout_ref);record=this.record(record.checkout_ref);
    }
    return this.launch(record,bound);
  }
  async subscribe(planId:string,session:Session,user?:User):Promise<CheckoutRecord>{
    const ref=randomReference('chk_');this.store.run('INSERT INTO checkouts(checkout_ref,session_hash,user_id,kind,subscription_plan_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',ref,session.session_hash,user?.user_id??null,'subscription',planId,Date.now(),Date.now());
    return this.launch(this.record(ref),this.identity.isBound(user,this.sandboxId)?user.flint_customer_id!:undefined);
  }
  // Provider returns observe payment state without replaying journaled work or refreshing the checkout.
  async readForReturn(ref:string):Promise<ReadCheckout>{
    const initial=this.record(ref);
    if(!initial.order_id||!initial.checkout_session_id)throw new LocalError('CHECKOUT_SETUP_INCOMPLETE',409);
    return this.store.locked(`order:${initial.order_id}`,async()=>{
      const record=this.record(ref);let session:CheckoutSession;
      try{session=await this.client.checkoutSessions.get(record.checkout_session_id!,undefined,record.checkout_auth_token?this.auth.checkout(record):this.auth.merchant());}
      catch(error){if(!sessionEnded(error))throw error;session=await this.client.checkoutSessions.get(record.checkout_session_id!,undefined,this.auth.merchant());}
      const order=await this.payments.read(record),sourced=await this.payments.withPaymentSources(record,order);
      const managedRead=['paid','partially_paid'].includes(session.status)||['invalidated','expired','closed'].includes(session.status)&&!session.is_in_recovery;
      const attempt=await this.payments.attempt(record,order,managedRead);
      return {record,session,order:sourced,result:this.payments.observe(record,sourced,attempt)};
    });
  }
  async read(ref:string,user?:User):Promise<ReadCheckout>{
    const initial=this.record(ref);
    if(!initial.order_id||!initial.checkout_session_id)throw new LocalError('CHECKOUT_SETUP_INCOMPLETE',409);
    return this.store.locked(`order:${initial.order_id}`,async assertOwnership=>{
      let record=this.record(ref);let session:CheckoutSession;let credentialsStale=false;
      await this.payments.recoverStripeFallback(record,assertOwnership);
      if(record.cart_dirty){await this.syncRecord(record);record=this.record(ref);}
      await this.replayRewardRelease(record);
      try{session=await this.client.checkoutSessions.get(record.checkout_session_id!,undefined,record.checkout_auth_token?this.auth.checkout(record):this.auth.merchant());}
      catch(error){
        if(!sessionEnded(error))throw error;
        credentialsStale=true;
        session=await this.client.checkoutSessions.get(record.checkout_session_id!,undefined,this.auth.merchant());
      }
      if(session.status==='open'&&!session.is_in_recovery&&!credentialsStale&&!record.needs_replacement&&await this.restoreContact(record))session=await this.client.checkoutSessions.get(record.checkout_session_id!,undefined,this.auth.checkout(record));
      const managedRead=['paid','partially_paid'].includes(session.status)||['invalidated','expired','closed'].includes(session.status)&&!session.is_in_recovery;
      let order=managedRead?await this.client.orders.get(record.order_id!,undefined,this.auth.merchant()):await this.payments.read(record);
      const unresolved=this.payments.unresolved(record);
      const unresolvedMutation=this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind NOT IN ('pay','resume','cancel','session_create','contact_restore','loyalty_release') AND status IN ('pending','unknown')",`order:${record.order_id}`);
      if(this.identity.isBound(user,this.sandboxId)&&order.customer_id!==user.flint_customer_id&&record.user_id===user.user_id){
        if(attemptOpen(order.active_payment_attempt)||unresolved||unresolvedMutation)this.notice(record,'signed_in_mid_checkout');
        else if(session.status==='open'&&record.kind==='order'){
          // The order's customer changes, so a reward the guest's confirmed credential applied comes off first. It runs
          // before the session closes: a failed release then leaves the open session, and the next read tries again.
          await this.releaseCheckoutRewards(record,order,'reward_released_signed_in');
          await this.action(record,'session_close',{},key=>this.client.checkoutSessions.close(record.checkout_session_id!,{},this.auth.merchant(key)));
          await this.action(record,'customer_bind',{customer_id:user.flint_customer_id},key=>this.client.orders.update(record.order_id!,{customer_id:user.flint_customer_id!},this.auth.merchant(key)));
          this.store.run('UPDATE checkouts SET needs_replacement=1 WHERE checkout_ref=?',ref);record.needs_replacement=1;
        }
      }
      if((credentialsStale||record.needs_replacement||['invalidated','expired','closed'].includes(session.status))&&!session.is_in_recovery&&!attemptOpen(order.active_payment_attempt)&&!unresolved&&!unresolvedMutation&&!paymentComplete(order)&&order.status==='open'){
        const previous=this.store.get<ActionRecord>('SELECT * FROM actions WHERE idempotency_key=?',`session-${record.checkout_ref}-${record.generation}`);
        const replay=previous&&(previous.status==='pending'||previous.status==='unknown'||previous.status!=='rejected'&&previous.body&&JSON.parse(previous.body).replace_checkout_session_id===record.checkout_session_id);
        if(!replay){this.store.run('UPDATE checkouts SET generation=generation+1 WHERE checkout_ref=?',ref);record=this.record(ref);}
        // The new session's credential isn't confirmed, and Flint charges a reward only to the credential that applied it.
        await this.releaseCheckoutRewards(record,order,'reward_released');
        record=await this.launch(record,this.identity.isBound(user,this.sandboxId)?user.flint_customer_id!:undefined,session.status==='open');
        const details=this.details(record);delete details.delivery_quote;delete details.delivery_selection;delete details.pickup_preview;delete details.quote_basis;delete details.verification;delete details.identified;this.saveDetails(record,details);
        this.notice(record,'checkout_refreshed');
        await this.restoreContact(record);
        session=await this.client.checkoutSessions.get(record.checkout_session_id!,undefined,this.auth.checkout(record));order=await this.client.orders.get(record.order_id!,undefined,this.auth.checkout(record));
        credentialsStale=false;
      }
      if(session.status==='open'&&!session.is_in_recovery&&!credentialsStale){
        const selected=order.governing_delivery_selection_id?await this.client.deliverySelections.get(order.governing_delivery_selection_id,undefined,this.auth.checkout(record)):undefined;
        const details=this.details(record);details.delivery_selection=selected;this.saveDetails(record,details);
        const stale=details.delivery_selection&&['expired','released','superseded'].includes(String(details.delivery_selection.status));
        const expiredQuote=details.delivery_quote&&Date.parse(details.delivery_quote.expires_at)<=Date.now();
        if((stale||expiredQuote||!details.delivery_selection&&!details.delivery_quote)&&details.quote_input&&!unresolved&&!unresolvedMutation&&!attemptOpen(order.active_payment_attempt)){
          await this.refreshQuote(record,details);order=await this.client.orders.get(record.order_id!,undefined,this.auth.checkout(record));
        }
      }
      const sourced=await this.payments.withPaymentSources(record,order);
      const attempt=await this.payments.attempt(record,order,managedRead);this.payments.remember(record,attempt);
      const result=this.payments.observe(record,sourced,attempt);
      const status=paymentComplete(order)?'paid':this.payments.next(result)==='bank_processing'?'bank_processing':'open';
      if(status!=='open'||record.status!==status)this.store.run('UPDATE checkouts SET status=?,completed_at=CASE WHEN ?=\'open\' THEN NULL ELSE COALESCE(completed_at,?) END,updated_at=? WHERE checkout_ref=?',status,status,Date.now(),Date.now(),ref);
      return {record,session,order:sourced,result};
    });
  }
  /**
   * Takes a reward the confirmed checkout credential applied off the order, with the API key. A pending reward charges
   * nothing until payment, so removing it only releases the points. Used when that credential stops being the one that
   * can pay: the session is replaced, the order's customer changes, or Flint refuses the payment for it. A reward is
   * never applied again on the strength of the earlier confirmation; the buyer confirms again or signs in.
   * @returns whether a reward came off
   */
  async releaseCheckoutRewards(record:CheckoutRecord,order:Pick<Order,'discounts'>,notice:ReleaseNotice|null):Promise<boolean>{
    const details=this.details(record);
    if(!details.checkout_reward)return false;
    const ids=(order.discounts??[]).filter(discount=>discount.source==='loyalty_reward'&&discount.status==='pending').map(discount=>discount.order_discount_id);
    if(!ids.length){this.afterRelease(record,null,false);return false;}
    // The notice is journaled with the release, so a replay after a lost response still tells the buyer.
    const journal:ReleaseJournal={order_discount_ids:ids,notice};
    await this.sendRelease(record,journal,`loyalty-release-${record.checkout_ref}-${ids.join('-')}`);
    return true;
  }
  private async sendRelease(record:CheckoutRecord,journal:ReleaseJournal,key:string){
    await this.action(record,'loyalty_release',journal,idempotencyKey=>this.client.orders.removeDiscounts(record.order_id!,{order_discount_ids:journal.order_discount_ids},this.auth.merchant(idempotencyKey)),key);
    this.afterRelease(record,journal.notice,true);
  }
  private afterRelease(record:CheckoutRecord,notice:ReleaseNotice|null,released:boolean){
    if(notice)this.notice(record,notice);
    const details=this.details(record);delete details.checkout_reward;
    // Like a discount change, the repriced order is quoted and its delivery chosen again.
    if(released){delete details.delivery_selection;delete details.delivery_quote;}
    this.saveDetails(record,details);
  }
  /** A release whose outcome is unknown is sent again with its saved key before anything else reads the order. */
  async replayRewardRelease(record:CheckoutRecord){
    const row=this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind='loyalty_release' AND status IN ('pending','unknown')",`order:${record.order_id}`);
    if(!row?.body)return;
    await this.sendRelease(record,JSON.parse(row.body) as ReleaseJournal,row.idempotency_key);
  }
  /** Pay was refused because the reward's credential is no longer confirmed: take the reward off under the order lock. */
  async releaseAfterPayRefusal(ref:string):Promise<boolean>{
    const initial=this.record(ref);
    return this.store.locked(`order:${initial.order_id}`,async()=>{
      const record=this.record(ref);
      const order=await this.client.orders.get(record.order_id!,undefined,this.auth.merchant());
      if(attemptOpen(order.active_payment_attempt))return false;
      // The pay answer says what happened, so no notice is left for later.
      return this.releaseCheckoutRewards(record,order,null);
    });
  }
  async refreshQuote(record:CheckoutRecord,details:Details){
    const input={expected_delivery_selection_id:details.delivery_selection?.delivery_selection_id??null,...details.quote_input};
    const quoted=await this.action(record,'delivery_requote',input,key=>this.client.deliveryQuotes.create({checkout_session_id:record.checkout_session_id!,...input},this.auth.checkout(record,key))) as Quote;
    details.delivery_quote=quoted;delete details.delivery_selection;
    details.quote_basis={selection_id:input.expected_delivery_selection_id};
    this.saveDetails(record,details);this.notice(record,'delivery_requoted');
  }
  project(read:ReadCheckout){
    const details=this.details(read.record);const next=this.payments.next(read.result);
    const verification=details.verification?{status:'code_sent',purpose:details.verification.purpose,delivery_channel:details.verification.channel,masked_email:details.verification.email,email:details.verification.requested_email,phone_last_digits:details.verification.phone_last_digits}:undefined;
    return {checkout_ref:read.record.checkout_ref,kind:read.record.kind,collection_kind:collectionKind(read.order,read.record.kind),session:safeSession(read.session),order:safeOrder(read.order),attempt:safeAttempt(read.result.attempt),next,
      payment_collection:buyerSafe(read.order.payment_collection??read.session.payment_collection),setup_collection:buyerSafe(read.order.setup_collection??read.session.setup_collection),
      delivery_quote:buyerSafe(details.delivery_quote),delivery_selection:buyerSafe(details.delivery_selection),pickup_locations:pickupLocations(details.pickup_preview),pickup_search:details.pickup_preview?{postal_code:details.pickup_preview.postal_code}:undefined,verification,
      contact_name:details.name,billing_address:details.billing_address??null,notices:this.displayNotices(read.record),approved_outstanding_money:read.order.settlement_amounts.outstanding_money};
  }
  async cartLock(cart:Cart,session:Session,user?:User):Promise<CheckoutRecord|undefined>{
    return this.store.locked(`cart:${cart.cart_id}`,async()=>{
      const records=this.store.all<CheckoutRecord>("SELECT * FROM checkouts WHERE cart_id=? AND status='open' AND order_id IS NOT NULL ORDER BY order_id",cart.cart_id).filter(record=>record.session_hash===session.session_hash||!!user&&record.user_id===user.user_id);
      const read=async(index:number):Promise<CheckoutRecord|undefined>=>{
        if(index<records.length)return this.store.locked(`order:${records[index]!.order_id}`,()=>read(index+1));
        for(const stale of records){
          const record=this.record(stale.checkout_ref);
          if(this.payments.unresolved(record))return record;
          const order=await this.client.orders.get(record.order_id!,undefined,this.auth.merchant());
          if(attemptOpen(order.active_payment_attempt))return record;
        }
      };
      return read(0);
    });
  }
  async previewPickup(ref:string,buyer_location:{type:'address';address:{postal_code:string;country:string}}):Promise<void>{
    const initial=this.record(ref);
    return this.store.locked(`order:${initial.order_id}`,async()=>{
      const record=this.record(ref);
      if(this.payments.unresolved(record))throw new LocalError('CHECKOUT_PAYMENT_RESOLVING',409);
      if(this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind NOT IN ('pay','resume','cancel') AND status IN ('pending','unknown')",`order:${record.order_id}`))throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
      const order=await this.payments.read(record);if(attemptOpen(order.active_payment_attempt))throw new LocalError('PAYMENT_ATTEMPT_IN_PROGRESS',409);
      const details=this.details(record);
      const response=await this.client.deliveryPreviews.create({mode:'pickup_locations',checkout_session_id:record.checkout_session_id!,buyer_location},this.auth.checkout(record));
      if((response as {mode?:string}).mode!=='pickup_locations')throw new LocalError('DELIVERY_SERVICE_UNAVAILABLE',503);
      const preview=response as {evaluated_at:string;locations:DeliveryPickupAvailabilityLocationResource[]};
      details.pickup_preview={postal_code:buyer_location.address.postal_code,country:buyer_location.address.country,evaluated_at:preview.evaluated_at,locations:preview.locations.filter(item=>item.candidate_outcome.type==='available'&&item.compatible_methods.length>0).map(item=>({location_id:item.location.location_id,name:item.location.name,address:item.location.address,distance_meters:item.distance_meters,delivery_method_ids:item.compatible_methods.map(method=>method.delivery_method_id)}))};
      // A search owns the delivery section: the earlier shipping quote is only local state, so drop it unless a selection is active.
      if(!details.delivery_selection){delete details.delivery_quote;delete details.quote_input;delete details.quote_basis;}
      this.saveDetails(record,details);
    });
  }
  /** The unresolved journaled input for a mutation kind, read without the order lock so callers can decide what to run before taking it. */
  pendingInput<T>(ref:string,kind:string):T|undefined{
    const record=this.record(ref);
    const pending=this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind=? AND status IN ('pending','unknown')",`order:${record.order_id}`,kind);
    return pending?.body?(JSON.parse(pending.body) as {input:T}).input:undefined;
  }
  /** `body` may be built under the order lock from current details and the unresolved journal input, so a replay reuses the journaled request instead of rebuilding it. */
  async mutate<T>(ref:string,kind:string,input:unknown,call:(record:CheckoutRecord,key:string,context:MutationContext)=>Promise<T>):Promise<T>{
    const initial=this.record(ref);
    return this.store.locked(`order:${initial.order_id}`,async()=>{
      const record=this.record(ref);
      if(this.payments.unresolved(record))throw new LocalError('CHECKOUT_PAYMENT_RESOLVING',409);
      const pending=this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind NOT IN ('pay','resume','cancel') AND status IN ('pending','unknown')",`order:${record.order_id}`);
      if(pending&&pending.kind!==kind)throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
      const order=await this.payments.read(record);
      if(attemptOpen(order.active_payment_attempt))throw new LocalError('PAYMENT_ATTEMPT_IN_PROGRESS',409);
      const details=this.details(record);
      const saved=pending?.body?JSON.parse(pending.body) as {input:unknown;context:MutationContext}:undefined;
      const body=typeof input==='function'?(input as (details:Details,saved?:{input:unknown})=>unknown)(details,saved):input;
      if(saved&&JSON.stringify(saved.input)!==JSON.stringify(body))throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
      const context=saved?.context??{order_version:order.version,delivery_selection_id:details.delivery_selection?.delivery_selection_id??null,delivery_quote_id:details.delivery_quote?.delivery_quote_id,customer_verification_id:details.verification?.customer_verification_id};
      if(kind==='gift_remove')this.store.abandonGiftChallenges(ref,`order:${record.order_id}`);
      return this.action(record,kind,{input:body,context},key=>call(record,key,context));
    });
  }
  async giftOutcome(record:CheckoutRecord,action:ActionRecord,error:unknown,retry=false):Promise<GiftChallengeView>{
    this.store.closeGiftChallenges(record.checkout_ref);
    const parsed=challengeFromError(error,this.config.giftChallengeOrigin);
    if(!parsed){
      if(retry)logGiftChallenge({outcome:unknownOutcome(error)?'retry_unknown':'retry_rejected',cause:appError(error).code,checkout_ref:record.checkout_ref,flint_request_id:appError(error).request_id});
      throw error;
    }
    let outcome;
    try{outcome=await confirmWithSession(parsed,()=>this.client.checkoutSessions.get(record.checkout_session_id!,undefined,this.auth.checkout(record)),record.checkout_session_id!);}
    catch(readError){this.store.run("UPDATE actions SET status='unknown' WHERE action_id=?",action.action_id);throw readError;}
    if(outcome.kind==='challenge'){
      const challengeId=newChallengeId();this.store.issueGiftChallenge(record.checkout_ref,action.action_id,record.checkout_session_id!,challengeId);
      logGiftChallenge({outcome:'issued',checkout_ref:record.checkout_ref,flint_request_id:appError(error).request_id});
      return {challenge_id:challengeId,url:outcome.url,session_tag:sessionTag(challengeId,record.checkout_session_id!),reason:outcome.reason,expires_in_seconds:900};
    }
    this.store.run("UPDATE actions SET status='rejected' WHERE action_id=?",action.action_id);
    if(outcome.kind==='origin_required'){
      const details=this.details(record),now=Date.now();
      if(!details.gift_origin_replaced_at||now-details.gift_origin_replaced_at>=600000){
        details.gift_origin_replaced_at=now;this.saveDetails(record,details);this.store.run('UPDATE checkouts SET needs_replacement=1 WHERE checkout_ref=?',record.checkout_ref);
        logGiftChallenge({outcome:'origin_required',checkout_ref:record.checkout_ref,flint_request_id:appError(error).request_id});
        throw new LocalError('GIFT_CARD_CHALLENGE_ORIGIN_REQUIRED',409);
      }
    }
    logGiftChallenge({outcome:'unavailable',cause:outcome.kind==='unavailable'?outcome.cause:'origin_replacement_limit',checkout_ref:record.checkout_ref,flint_request_id:appError(error).request_id});
    throw new LocalError('GIFT_CARD_CHALLENGE_UNAVAILABLE',503);
  }
  async applyGift(ref:string,giftCardCode:string):Promise<GiftChallengeView|undefined>{
    const initial=this.record(ref);
    return this.store.locked(`order:${initial.order_id}`,async()=>{
      const record=this.record(ref),resource=`order:${record.order_id}`;
      if(this.payments.unresolved(record))throw new LocalError('CHECKOUT_PAYMENT_RESOLVING',409);
      const pending=this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND kind NOT IN ('pay','resume','cancel') AND status IN ('pending','unknown')",resource);
      if(pending&&pending.kind!=='gift')throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
      const order=await this.payments.read(record);if(attemptOpen(order.active_payment_attempt))throw new LocalError('PAYMENT_ATTEMPT_IN_PROGRESS',409);
      const input={code_hash:createHash('sha256').update(giftCardCode).digest('hex')},details=this.details(record);
      const saved=pending?.body?JSON.parse(pending.body) as {input:{code_hash:string};context:MutationContext}:undefined;
      if(saved&&saved.input.code_hash!==input.code_hash)throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
      const context=saved?.context??{order_version:order.version,delivery_selection_id:details.delivery_selection?.delivery_selection_id??null,delivery_quote_id:details.delivery_quote?.delivery_quote_id,customer_verification_id:details.verification?.customer_verification_id};
      if(!context.order_version)throw new LocalError('ORDER_CHANGED_REFRESH_REQUIRED',409);
      this.store.abandonGiftChallenges(ref,resource);
      let action:ActionRecord|undefined;
      try{
        await this.action(record,'gift',{input,context},key=>{action=this.store.get<ActionRecord>('SELECT * FROM actions WHERE idempotency_key=?',key);return this.client.orders.applyGiftCard(record.order_id!,{code:giftCardCode,expected_version:context.order_version!},this.auth.checkout(record,key));},undefined,error=>challengeFromError(error,this.config.giftChallengeOrigin)?'challenge':undefined);
      }catch(error){if(!action)throw error;return this.giftOutcome(record,action,error);}
    });
  }
  async retryGift(ref:string,challengeId:string,giftCardCode:string,proof:string):Promise<GiftChallengeView|undefined>{
    const initial=this.record(ref);
    return this.store.locked(`order:${initial.order_id}`,async()=>{
      const record=this.record(ref),row=this.store.get<GiftChallengeRecord>('SELECT * FROM gift_challenges WHERE challenge_id=? AND checkout_ref=?',challengeId,ref);
      if(!row)throw new LocalError('GIFT_CHALLENGE_EXPIRED',409);
      if(record.checkout_session_id!==row.checkout_session_id){this.store.run("UPDATE gift_challenges SET status='closed' WHERE challenge_id=? AND status IN ('open','retrying')",row.challenge_id);throw new LocalError('GIFT_CHALLENGE_SESSION_CHANGED',409);}
      if(row.status!=='open'||row.expires_at<=Date.now())throw new LocalError('GIFT_CHALLENGE_EXPIRED',409);
      const reject=(code:string):never=>{this.store.closeGiftChallenges(ref);this.store.run("UPDATE actions SET status='rejected' WHERE action_id=? AND status='challenge'",row.action_id);throw new LocalError(code,409);};
      if(this.payments.unresolved(record))reject('CHECKOUT_PAYMENT_RESOLVING');
      const action=this.store.get<ActionRecord>('SELECT * FROM actions WHERE action_id=?',row.action_id);
      const saved=action?.body?JSON.parse(action.body) as {input:{code_hash:string};context:MutationContext}:undefined;
      if(action?.kind!=='gift'||action.status!=='challenge'||saved?.input.code_hash!==createHash('sha256').update(giftCardCode).digest('hex'))reject('GIFT_CHALLENGE_CODE_CHANGED');
      let order:Order;try{order=await this.payments.read(record);}catch(error){this.store.closeGiftChallenges(ref);throw error;}
      if(attemptOpen(order.active_payment_attempt))reject('PAYMENT_ATTEMPT_IN_PROGRESS');
      if(order.version!==saved!.context.order_version)reject('GIFT_CHALLENGE_ORDER_CHANGED');
      this.store.claimGiftChallenge(row);
      try{
        await applyWithProof(this.client,this.auth,record,giftCardCode,saved!.context.order_version!,action!.idempotency_key,proof);
        this.store.run("UPDATE actions SET status='succeeded' WHERE action_id=?",action!.action_id);this.store.closeGiftChallenges(ref);
        logGiftChallenge({outcome:'retry_applied',checkout_ref:ref});
      }catch(error){
        this.store.run('UPDATE actions SET status=? WHERE action_id=?',challengeFromError(error,this.config.giftChallengeOrigin)?'challenge':unknownOutcome(error)?'unknown':'rejected',action!.action_id);
        return this.giftOutcome(record,action!,error,true);
      }
    });
  }
  async editCart<T>(cart:Cart,edit:()=>Promise<T>):Promise<T>{
    return this.store.locked(`cart:${cart.cart_id}`,async()=>{
      const records=this.store.all<CheckoutRecord>("SELECT * FROM checkouts WHERE cart_id=? AND status='open' AND order_id IS NOT NULL ORDER BY order_id",cart.cart_id);
      const run=async(index:number):Promise<T>=>{
        if(index<records.length)return this.store.locked(`order:${records[index]!.order_id}`,()=>run(index+1));
        for(const record of records){if(this.payments.unresolved(record))throw new LocalError('CHECKOUT_PAYMENT_RESOLVING',409);const order=await this.client.orders.get(record.order_id!,undefined,this.auth.merchant());if(attemptOpen(order.active_payment_attempt))throw new LocalError('PAYMENT_ATTEMPT_IN_PROGRESS',409);}
        this.dirty(cart);const result=await edit();for(const record of records)await this.syncRecord(this.record(record.checkout_ref));return result;
      };
      return run(0);
    });
  }
  async mergeCart(session:Session,user:User){
    const carts=this.store.all<Cart>("SELECT * FROM carts WHERE status='open' AND (user_id=? OR (session_hash=? AND user_id IS NULL)) ORDER BY cart_id",user.user_id,session.session_hash);
    const run=async(index:number):Promise<void>=>{
      if(index<carts.length)return this.store.locked(`cart:${carts[index]!.cart_id}`,()=>run(index+1));
      this.carts.merge(session,user);
    };
    return this.store.locked(`cart-merge:${user.user_id}`,()=>run(0));
  }
  dirty(cart:Cart){this.store.run("UPDATE checkouts SET cart_dirty=1 WHERE cart_id=? AND status='open'",cart.cart_id);}
  async syncCart(cart:Cart){
    for(const record of this.store.all<CheckoutRecord>("SELECT * FROM checkouts WHERE cart_id=? AND status='open' AND cart_dirty=1",cart.cart_id)){
      await this.store.locked(`order:${record.order_id}`,()=>this.syncRecord(this.record(record.checkout_ref)));
    }
  }
  async syncRecord(record:CheckoutRecord){
    if(!record.cart_id||!record.order_id)return;
    if(this.payments.unresolved(record))return;
    // Only an applied edit can have ended the session; a sync that changes nothing keeps it.
    let applied=false;
    const cart=this.store.get<Cart>('SELECT * FROM carts WHERE cart_id=?',record.cart_id)!;
    for(let count=0;count<64;count++){
      const order=await this.client.orders.get(record.order_id,undefined,this.auth.merchant());
      if(attemptOpen(order.active_payment_attempt)){this.notice(record,'signed_in_mid_checkout');return;}
      if(order.payment_status==='paid'||order.status!=='open'){this.store.run('UPDATE checkouts SET cart_dirty=0 WHERE checkout_ref=?',record.checkout_ref);return;}
      const pending=this.store.get<ActionRecord>("SELECT * FROM actions WHERE resource=? AND status IN ('pending','unknown')",`order:${record.order_id}`);
      if(pending&&pending.kind!=='cart_sync')throw new LocalError('ACTION_RECONCILIATION_REQUIRED',409);
      if(pending)applied=true;
      type Change={type:'add'|'update'|'delete';variant_id:string;line_id?:string;quantity?:number};
      let change=pending?.body?JSON.parse(pending.body) as Change:undefined;
      if(!change){
        const desired=this.carts.lines(cart);
        const extra=order.line_items.find(item=>!desired.some(line=>line.variant_id===item.variant_id));
        const different=desired.find(line=>!order.line_items.some(item=>item.variant_id===line.variant_id&&Number(item.quantity)===line.quantity));
        if(extra)change={type:'delete',variant_id:extra.variant_id!,line_id:extra.order_line_item_id};
        else if(different){const remote=order.line_items.find(item=>item.variant_id===different.variant_id);change={type:remote?'update':'add',variant_id:different.variant_id,line_id:remote?.order_line_item_id,quantity:different.quantity};}
      }
      if(!change){this.store.run('UPDATE checkouts SET cart_dirty=0,needs_replacement=MAX(needs_replacement,?) WHERE checkout_ref=?',applied?1:0,record.checkout_ref);return;}
      const input=change;
      await this.action(record,'cart_sync',input,key=>input.type==='delete'
        ?this.client.orders.deleteLineItem(record.order_id!,input.line_id!,undefined,this.auth.merchant(key))
        :input.type==='update'?this.client.orders.updateLineItem(record.order_id!,input.line_id!,{quantity:input.quantity},this.auth.merchant(key))
        :this.client.orders.createLineItems(record.order_id!,{line_items:[{type:'variant',variant_id:input.variant_id,quantity:input.quantity}]},this.auth.merchant(key)));
      applied=true;
    }
    throw new LocalError('CART_RECONCILIATION_REQUIRED',409);
  }
  async subscription(read:ReadCheckout):Promise<Subscription|undefined>{
    if(read.record.kind!=='subscription'||!read.order.subscription_id)return undefined;
    if(!read.record.checkout_auth_token)return this.client.subscriptions.get(read.order.subscription_id,undefined,this.auth.merchant());
    try{return await this.client.subscriptions.get(read.order.subscription_id,undefined,this.auth.checkout(read.record));}
    catch(error){
      if(read.order.payment_status==='paid'&&sessionEnded(error))return this.client.subscriptions.get(read.order.subscription_id,undefined,this.auth.merchant());
      throw error;
    }
  }
}
