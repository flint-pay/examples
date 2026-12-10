import test from 'node:test';
import assert from 'node:assert/strict';
import type {Client,RequestOptions} from '@flintpay/node';
import {flintError} from './support/flint-error.ts';
import {createAuth} from '../../src/server/flint/auth.ts';
import {Loyalty,appliedReward,summarize} from '../../src/server/flint/loyalty.ts';
import type {LoyaltyInput} from '../../src/server/flint/loyalty.ts';
import type {CustomerTokens} from '../../src/server/flint/customer-session.ts';
import {IdentityStore} from '../../src/server/identity/index.ts';
import type {User} from '../../src/server/identity/index.ts';
import type {CheckoutRecord} from '../../src/server/store/db.ts';
import {declineText,discountLabel,earnedMessage,howItWorks,loyaltyBuyer,pointsText} from '../../src/shared/loyalty.ts';
import {copy} from '../../src/shared/copy.ts';

const beans={singular:'bean',plural:'beans'};
const usd=(amount:string)=>({amount,currency:'USD'});
const program={loyalty_program_id:'lyp_unit',name:'Bean Club',status:'active',points_name:beans,
  earning_rules:[{type:'spend',points:1,spend_money:usd('100'),schedule:null,item_rules:null,eligibility_rules:null},{type:'enrollment',points:250,schedule:null}]};
const reward=(id:string,name:string,cost:number,amount:string,status='active')=>({loyalty_reward_id:id,name,description:null,points_cost:cost,status,discount:{discount_class:'order',application_method:{type:'amount_off',amount_off_money:usd(amount)}}});
const rewards=[reward('lyr_ten','$10 off your order',450,'1000'),reward('lyr_five','$5 off your order',250,'500'),reward('lyr_old','Old reward',100,'100','inactive')];

test('the verified-buyer gate: a signed-in buyer on their own order, or a guest who confirmed a code here',()=>{
  assert.equal(loyaltyBuyer({kind:'order',signedInCustomerId:'cus_a',orderCustomerId:'cus_a'}),'signed_in');
  assert.equal(loyaltyBuyer({kind:'order',signedInCustomerId:'cus_a',orderCustomerId:'cus_b'}),'guest','an order bound to someone else is not theirs to spend on');
  assert.equal(loyaltyBuyer({kind:'order',signedInCustomerId:'cus_a',orderCustomerId:null}),'guest','a guest order of a signed-in buyer still needs the code step');
  assert.equal(loyaltyBuyer({kind:'order',confirmedEmail:'buyer@example.com'}),'confirmed');
  assert.equal(loyaltyBuyer({kind:'order'}),'guest');
  assert.equal(loyaltyBuyer({kind:'subscription',signedInCustomerId:'cus_a',orderCustomerId:'cus_a'}),'not_offered','rewards never apply to subscriptions');
});

test('the program summary keeps one plain spend rule, the joining bonus and active rewards, cheapest first',()=>{
  const summary=summarize(program as never,rewards as never);
  assert.deepEqual(summary.earn,{points:1,spend_money:usd('100')});
  assert.equal(summary.enrollment_points,250);
  assert.deepEqual(summary.rewards.map(item=>[item.loyalty_reward_id,item.discount_label]),[['lyr_five','$5 off'],['lyr_ten','$10 off']]);
  const narrowed=summarize({...program,earning_rules:[{type:'spend',points:2,spend_money:usd('100'),item_rules:{all:[]}}]} as never,[]);
  assert.equal(narrowed.earn,null,'a rule for some items only is not summed up in one line');
});

test('the home line is built from the program, not hard-coded numbers',()=>{
  const summary=summarize(program as never,rewards as never);
  assert.equal(howItWorks(summary),'Earn 1 bean for every $1, plus 250 beans on your first order. 250 beans gets $5 off.');
  assert.equal(howItWorks({...summary,enrollment_points:0,earn:{points:2,spend_money:usd('500')}}),'Earn 2 beans for every $5. 250 beans gets $5 off.');
  assert.equal(howItWorks({...summary,earn:null,rewards:[]}),null);
  const explicit=summarize({...program,automatic_enrollment_enabled:false} as never,rewards as never);
  assert.equal(howItWorks(explicit),'Earn 1 bean for every $1, plus 250 beans for joining. 250 beans gets $5 off.','without automatic enrollment the bonus is not tied to the first order');
  assert.equal(howItWorks(null),null);
  assert.equal(discountLabel({type:'percent_off',percent_off:10}),'10% off');
  assert.equal(discountLabel({type:'percent_off',percent_off:100},'line_item'),null,'a free item reads by its name instead');
});

test('points read in the program\'s own words',()=>{
  assert.equal(pointsText(1,beans),'1 bean');assert.equal(pointsText(1250,beans),'1,250 beans');
  const option={loyalty_reward_id:'lyr_ten',name:'$10 off your order',points_cost:450,can_apply:false,decline_reason:'insufficient_points',discount_money:null};
  assert.equal(declineText(option,250,beans,copy.loyalty.decline),'200 more beans needed');
  assert.equal(declineText({...option,decline_reason:'not_eligible'},250,beans,copy.loyalty.decline),"Doesn't apply to this order");
  assert.equal(declineText({...option,decline_reason:'something_new'},250,beans,copy.loyalty.decline),'Not available on this order');
});

function fixture(options:{preview?:()=>Promise<unknown>;programs?:()=>Promise<unknown>}={}){
  const identity=new IdentityStore(':memory:');
  const calls:{op:string;mode:string}[]=[];
  const mode=(request?:RequestOptions)=>request?.apiKey?'merchant':request?.checkoutToken?'checkout':request?.customerToken?'customer':'none';
  const client={
    loyaltyPrograms:{list:async(_params:unknown,request:RequestOptions)=>{calls.push({op:'programs',mode:mode(request)});return options.programs?options.programs():{data:[program]};}},
    loyaltyRewards:{listItems:async function*(){yield* rewards;}},
    loyaltyRewardPreviews:{create:async(_params:unknown,request:RequestOptions)=>{calls.push({op:'preview',mode:mode(request)});return options.preview?options.preview():{available_points:520,estimated_points:42,loyalty_account_id:'lya_unit',points_name:beans,rewards:[{loyalty_reward_id:'lyr_five',name:'$5 off your order',description:null,points_cost:250,can_apply:true,decline_reason:null,discount_money:usd('500')}]};}},
  } as unknown as Client;
  const loyalty=new Loyalty(client,createAuth('flint_test_FIXTURE'),identity,'test_sandbox',{} as CustomerTokens);
  const user:User={user_id:'usr_unit',email:'buyer@example.com',name:'Buyer',password_hash:'',created_at:0,email_verified_at:1,flint_customer_id:'cus_unit',flint_sandbox_id:'test_sandbox',status:'active'};
  const record={checkout_ref:'chk_unit',kind:'order',user_id:user.user_id,order_id:'ord_unit',checkout_session_id:'cs_unit',checkout_auth_token:'ckat_unit'} as unknown as CheckoutRecord;
  const block={estimated_points:42,earned_points:null,can_apply_reward:true,points_name:beans};
  const input=(patch:Partial<LoyaltyInput>={}):LoyaltyInput=>({record,order:{order_id:'ord_unit',customer_id:null,status:'open',payment_status:'unpaid',loyalty:block,discounts:[]},session:{status:'open',can_identify_customer:true},...patch});
  return {loyalty,calls,user,record,input};
}

test('a store with no program shows no loyalty at all',async()=>{
  const {loyalty,calls,input}=fixture();
  assert.equal(await loyalty.checkoutView(input({order:{order_id:'ord_unit',status:'open',loyalty:null}})),null);
  assert.deepEqual(calls,[]);
});

test('a guest sees the estimate and the code step, and Flint is never asked for their balance',async()=>{
  const {loyalty,calls,input}=fixture();
  const view=await loyalty.checkoutView(input());
  assert.equal(view?.buyer,'guest');assert.equal(view?.can_confirm,true);assert.equal(view?.estimated_points,42);assert.equal(view?.rewards,undefined);
  assert.deepEqual(calls,[]);
  const closed=await loyalty.checkoutView(input({session:{status:'open',can_identify_customer:false}}));
  assert.equal(closed?.can_confirm,false,'no code step when Flint would not send one');
});

test('a signed-in buyer previews rewards with the API key; a confirmed guest with the confirmed checkout credential',async()=>{
  const signedIn=fixture();
  const view=await signedIn.loyalty.checkoutView(signedIn.input({user:signedIn.user,order:{order_id:'ord_unit',customer_id:'cus_unit',status:'open',loyalty:{estimated_points:42,earned_points:null,can_apply_reward:true,points_name:beans}}}));
  assert.equal(view?.buyer,'signed_in');assert.equal(view?.available_points,520);assert.equal(view?.rewards?.[0]?.discount_money?.amount,'500');
  assert.deepEqual(signedIn.calls,[{op:'preview',mode:'merchant'}]);
  const confirmed=fixture();
  const guest=await confirmed.loyalty.checkoutView(confirmed.input({confirmedEmail:'buyer@example.com'}));
  assert.equal(guest?.buyer,'confirmed');assert.equal(guest?.can_confirm,false);
  assert.deepEqual(confirmed.calls,[{op:'preview',mode:'checkout'}]);
});

test('a confirmation Flint no longer honors sends the buyer back to the code step',async()=>{
  const {loyalty,input}=fixture({preview:async()=>{throw flintError(409,'ACTION_NOT_ALLOWED',{reason:'customer_verification_required'});}});
  const view=await loyalty.checkoutView(input({confirmedEmail:'buyer@example.com'}));
  assert.equal(view?.buyer,'guest');assert.equal(view?.can_confirm,true);assert.equal(view?.rewards,undefined);
});

test('subscriptions and paid orders never preview rewards',async()=>{
  const {loyalty,calls,input,record,user}=fixture();
  const subscription=await loyalty.checkoutView(input({record:{...record,kind:'subscription'},user,order:{order_id:'ord_unit',customer_id:'cus_unit',status:'open',loyalty:{estimated_points:22,earned_points:null,can_apply_reward:false,points_name:beans}}}));
  assert.equal(subscription?.buyer,'not_offered');assert.equal(subscription?.can_confirm,false);
  const paid=await loyalty.checkoutView(input({user,order:{order_id:'ord_unit',customer_id:'cus_unit',status:'open',payment_status:'paid',loyalty:{estimated_points:null,earned_points:42,can_apply_reward:false,points_name:beans}}}));
  assert.equal(paid?.earned_points,42);assert.equal(paid?.rewards,undefined);
  assert.deepEqual(calls,[]);
});

test('an applied reward shows with its points, and a canceled one is gone',()=>{
  const order={order_id:'ord_unit',discounts:[{order_discount_id:'odis_promo',source:'promotion'},{order_discount_id:'odis_old',source:'loyalty_reward',status:'canceled'},{order_discount_id:'odis_beans',source:'loyalty_reward',status:'pending',customer_facing_name:'$5 off your order',loyalty_points:250}]};
  assert.equal(appliedReward(order)?.order_discount_id,'odis_beans');
  assert.equal(appliedReward({order_id:'ord_unit',discounts:[order.discounts[1]!]}),undefined);
});

test('a key without loyalty scopes hides loyalty instead of breaking the store, and the summary is cached',async()=>{
  const denied=fixture({programs:async()=>{throw flintError(403,'INSUFFICIENT_SCOPE');}});
  const warn=console.warn;console.warn=()=>{};
  try{assert.equal(await denied.loyalty.summary(),null);}finally{console.warn=warn;}
  const {loyalty,calls}=fixture();
  const first=await loyalty.summary();await loyalty.summary();
  assert.equal(first?.points_name.plural,'beans');
  assert.equal(calls.filter(call=>call.op==='programs').length,1);
});

test('the signed-in buyer only counts on their own checkout',()=>{
  const {loyalty,user,record}=fixture();
  const order={order_id:'ord_unit',customer_id:'cus_unit'};
  assert.equal(loyalty.buyer({record,order,user}),'signed_in');
  assert.equal(loyalty.buyer({record:{...record,user_id:'usr_other'},order,user}),'guest');
  assert.equal(loyalty.buyer({record,order,user:{...user,email_verified_at:null}}),'guest','an account without a confirmed email is not linked to a customer');
  assert.equal(loyalty.buyer({record,order,user:{...user,flint_sandbox_id:'test_other'}}),'guest');
});

test('the confirmation never promises points flatly to a guest, and never says a guest earned 0',()=>{
  const view=(buyer:'signed_in'|'confirmed'|'guest',earned_points:number|null,last_estimate:number|null=35)=>({buyer,earned_points,last_estimate,points_name:beans});
  for(const buyer of ['signed_in','confirmed'] as const){
    assert.deepEqual(earnedMessage(view(buyer,null)),{state:'estimate',points:35,text:"You'll earn about 35 beans once your payment posts.",collect:false},buyer);
    assert.deepEqual(earnedMessage(view(buyer,0)),{state:'none',points:0,text:"This order didn't earn beans.",collect:false},buyer);
  }
  // A returning guest who didn't confirm earns only once their guest purchases are linked: they're told how.
  assert.deepEqual(earnedMessage(view('guest',null)),{state:'estimate',points:35,text:"You'll earn about 35 beans once your payment posts.",collect:true});
  assert.deepEqual(earnedMessage(view('guest',0)),{state:'none',points:0,text:"This order hasn't earned beans yet.",collect:true});
  assert.equal(copy.loyalty.collect,"If you've ordered here before, sign in or create an account with this email to collect them.");
  // Once Flint decides, the real points show, for everyone.
  for(const buyer of ['signed_in','confirmed','guest'] as const)assert.deepEqual(earnedMessage(view(buyer,42)),{state:'earned',points:42,text:'You earned 42 beans with this order.',collect:false});
  assert.equal(earnedMessage(view('guest',1))?.text,'You earned 1 bean with this order.');
  assert.equal(earnedMessage(view('guest',null,0)),null,'no estimate, nothing to say');
  assert.equal(earnedMessage(null),null);
});
