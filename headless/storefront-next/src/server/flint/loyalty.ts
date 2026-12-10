import type {Client,LoyaltyProgram,LoyaltyReward,BuyerLoyaltyTransaction} from '@flintpay/node';
import {SdkError} from '@flintpay/node';
import type {Auth} from './auth.ts';
import type {CustomerTokens} from './customer-session.ts';
import {condition} from './errors.ts';
import {IdentityStore} from '../identity/index.ts';
import type {User} from '../identity/index.ts';
import type {CheckoutRecord} from '../store/db.ts';
import {discountLabel,loyaltyBuyer} from '../../shared/loyalty.ts';
import type {CheckoutLoyalty,LoyaltyBuyer,PointsName,ProgramSummary,RewardOption} from '../../shared/loyalty.ts';
import type {Money} from '../../shared/types.ts';

/** What a checkout needs to work out its loyalty view. */
export type LoyaltyInput={
  record:CheckoutRecord;
  order:{order_id:string;customer_id?:string|null;status?:string;payment_status?:string;loyalty?:{estimated_points:number|null;earned_points:number|null;can_apply_reward:boolean;points_name:PointsName}|null;discounts?:readonly {order_discount_id:string;status?:string;source?:string;customer_facing_name?:string|null;loyalty_points?:number|null;applied_money?:Money|null}[]|null};
  session:{status?:string;can_identify_customer?:boolean|null};
  user?:User;
  confirmedEmail?:string|null;
  lastEstimate?:number|null;
};

export type RewardsAccount={
  program:{name:string;points_name:PointsName};
  account:{available_points:number;points_balance:number;reserved_points:number;lifetime_points:number}|null;
  rewards:{loyalty_reward_id:string;name:string;description:string|null;points_cost:number}[];
  activity:{loyalty_transaction_id:string;transaction_type:string;points:number;description:string|null;order_id:string|null;created_at:string;earnings:{type:string;points:number}[]}[];
};

/** The applied reward on an order, if any. A canceled one no longer counts. */
export function appliedReward(order:LoyaltyInput['order']){
  return order.discounts?.find(discount=>discount.source==='loyalty_reward'&&discount.status!=='canceled');
}

/** Builds the program summary the store shows from Flint's program and reward resources. */
export function summarize(program:Pick<LoyaltyProgram,'name'|'points_name'|'earning_rules'|'automatic_enrollment_enabled'>,rewards:readonly Pick<LoyaltyReward,'loyalty_reward_id'|'name'|'description'|'points_cost'|'status'|'discount'>[]):ProgramSummary{
  const rules=program.earning_rules as {type?:string;points?:number;spend_money?:Money;schedule?:unknown;item_rules?:unknown;eligibility_rules?:unknown}[];
  // A rule narrowed to some items, some orders or some dates can't be summed up in one line, so it's left out.
  const spend=rules.filter(rule=>rule.type==='spend'&&!rule.schedule&&!rule.item_rules&&!rule.eligibility_rules);
  const enrollment=rules.filter(rule=>rule.type==='enrollment'&&!rule.schedule).reduce((sum,rule)=>sum+(rule.points??0),0);
  return {name:program.name,points_name:{singular:program.points_name.singular,plural:program.points_name.plural},
    earn:spend.length===1&&spend[0]!.spend_money&&spend[0]!.points?{points:spend[0]!.points,spend_money:{amount:String(spend[0]!.spend_money.amount),currency:spend[0]!.spend_money.currency}}:null,
    enrollment_points:enrollment,
    automatic_enrollment:program.automatic_enrollment_enabled!==false,
    rewards:rewards.filter(reward=>reward.status==='active').map(reward=>{
      const discount=reward.discount as {application_method?:{type?:string;amount_off_money?:Money|null;percent_off?:number|string|null};discount_class?:string}|undefined;
      return {loyalty_reward_id:reward.loyalty_reward_id,name:reward.name,description:reward.description??null,points_cost:reward.points_cost,discount_label:discountLabel(discount?.application_method,discount?.discount_class)};
    }).sort((a,b)=>a.points_cost-b.points_cost)};
}

/**
 * Loyalty in the storefront. The program and rewards are read with the API key and cached for a minute. Everything here
 * is optional: a sandbox with no active program, or a key without loyalty scopes, shows the store as it was.
 */
export class Loyalty {
  client:Client;auth:Auth;identity:IdentityStore;sandboxId:string;tokens:CustomerTokens;
  private cache?:{until:number;value:ProgramSummary|null};
  private balances=new Map<string,{until:number;value:{points:number;points_name:PointsName}|null}>();
  private warned=false;
  constructor(client:Client,auth:Auth,identity:IdentityStore,sandboxId:string,tokens:CustomerTokens){this.client=client;this.auth=auth;this.identity=identity;this.sandboxId=sandboxId;this.tokens=tokens;}

  private skip(error:unknown,what:string):null{
    // Missing loyalty scopes or a brief outage hide loyalty instead of breaking the page. Log the first one only.
    if(!this.warned){this.warned=true;console.warn(JSON.stringify({event:'loyalty_unavailable',what,code:error instanceof SdkError?error.code:'UNKNOWN_ERROR',status:error instanceof SdkError?error.status:undefined}));}
    return null;
  }

  async summary():Promise<ProgramSummary|null>{
    if(this.cache&&this.cache.until>Date.now())return this.cache.value;
    let value:ProgramSummary|null=null;
    try{
      const program=(await this.client.loyaltyPrograms.list({status:['active'],page_size:1},this.auth.merchant())).data[0];
      if(program){
        const rewards:LoyaltyReward[]=[];
        for await(const reward of this.client.loyaltyRewards.listItems({loyalty_program_id:program.loyalty_program_id,status:['active'],page_size:100},this.auth.merchant()))rewards.push(reward);
        value=summarize(program,rewards);
      }
    }catch(error){value=this.skip(error,'program');}
    this.cache={until:Date.now()+60_000,value};
    return value;
  }

  /** Who can spend points in this checkout. A signed-in buyer counts only on their own order. */
  buyer(input:Pick<LoyaltyInput,'record'|'order'|'user'|'confirmedEmail'>):LoyaltyBuyer{
    const bound=this.identity.isBound(input.user,this.sandboxId)&&input.record.user_id===input.user.user_id?input.user.flint_customer_id:null;
    return loyaltyBuyer({kind:input.record.kind as 'order'|'subscription',signedInCustomerId:bound,orderCustomerId:input.order.customer_id??null,confirmedEmail:input.confirmedEmail??null});
  }

  /** The credential that spends this buyer's points: the API key for a signed-in buyer, else the confirmed checkout credential. */
  authFor(buyer:LoyaltyBuyer,record:CheckoutRecord,idempotencyKey:string){
    return buyer==='signed_in'?this.auth.merchant(idempotencyKey):this.auth.checkout(record,idempotencyKey);
  }

  /**
   * The checkout's loyalty view. The order's `loyalty` block is the same for every credential; the reward preview,
   * which knows the buyer's balance, is read only for a buyer who can spend points.
   */
  async checkoutView(input:LoyaltyInput):Promise<CheckoutLoyalty|null>{
    const block=input.order.loyalty;
    if(!block)return null;
    let buyer=this.buyer(input);
    const applied=appliedReward(input.order);
    const open=input.order.status==='open'&&input.order.payment_status!=='paid'&&input.session.status==='open';
    const view:CheckoutLoyalty={points_name:{singular:block.points_name.singular,plural:block.points_name.plural},estimated_points:block.estimated_points,earned_points:block.earned_points,last_estimate:input.lastEstimate??null,buyer,can_confirm:false,
      applied:applied?{order_discount_id:applied.order_discount_id,name:applied.customer_facing_name??'',points:applied.loyalty_points??null,applied_money:applied.applied_money??null}:null};
    if(open&&(buyer==='signed_in'||buyer==='confirmed')&&(block.can_apply_reward||applied)){
      try{
        const preview=await this.client.loyaltyRewardPreviews.create({order_id:input.order.order_id},buyer==='signed_in'?this.auth.merchant():this.auth.checkout(input.record));
        view.available_points=preview.available_points;
        view.rewards=preview.rewards.map((reward):RewardOption=>({loyalty_reward_id:reward.loyalty_reward_id,name:reward.name,points_cost:reward.points_cost,can_apply:reward.can_apply,decline_reason:reward.decline_reason??null,discount_money:reward.discount_money?{amount:String(reward.discount_money.amount),currency:reward.discount_money.currency}:null}));
      }catch(error){
        // The confirmed credential was replaced, for example when the checkout was refreshed: the buyer confirms again.
        if(buyer==='confirmed'&&condition(error,'loyalty')==='LOYALTY_VERIFICATION_REQUIRED')buyer=view.buyer='guest';
        else this.skip(error,'preview');
      }
    }
    view.can_confirm=open&&buyer==='guest'&&input.session.can_identify_customer===true;
    return view;
  }

  /** The signed-in buyer's spendable points, for the header. Cached briefly so each page doesn't call Flint. */
  async balance(user:User|undefined,fresh=false):Promise<{points:number;points_name:PointsName}|null>{
    if(!this.identity.isBound(user,this.sandboxId))return null;
    const cached=this.balances.get(user.user_id);
    if(!fresh&&cached&&cached.until>Date.now())return cached.value;
    let value:{points:number;points_name:PointsName}|null=null;
    try{
      // Read as the buyer, so the header works even when the API key can't read loyalty.
      const [programs,accounts]=await this.tokens.read(user,options=>Promise.all([this.client.me.listLoyaltyPrograms({page_size:1},options),this.client.me.listLoyaltyAccounts({page_size:10},options)]));
      const program=programs.data[0];
      if(program){
        const account=accounts.data.find(row=>row.loyalty_program_id===program.loyalty_program_id&&row.status!=='archived');
        value={points:account?.available_points??0,points_name:{singular:program.points_name.singular,plural:program.points_name.plural}};
      }
    }catch(error){value=this.skip(error,'balance');}
    this.balances.set(user.user_id,{until:Date.now()+30_000,value});
    return value;
  }

  /** The Rewards page: the buyer's program, balance, reward catalog and recent activity, read as the buyer. */
  async account(user:User):Promise<RewardsAccount|null>{
    const [programs,accounts,rewards,activity]=await this.tokens.read(user,options=>Promise.all([
      this.client.me.listLoyaltyPrograms({page_size:1},options),this.client.me.listLoyaltyAccounts({page_size:10},options),
      this.client.me.listLoyaltyRewards({page_size:50},options),this.client.me.listLoyaltyTransactions({page_size:10},options)
    ]));
    const program=programs.data[0];
    if(!program)return null;
    const account=accounts.data.find(row=>row.loyalty_program_id===program.loyalty_program_id&&row.status!=='archived');
    if(account)this.balances.set(user.user_id,{until:Date.now()+30_000,value:{points:account.available_points,points_name:program.points_name}});
    return {program:{name:program.name,points_name:{singular:program.points_name.singular,plural:program.points_name.plural}},
      account:account?{available_points:account.available_points,points_balance:account.points_balance,reserved_points:account.reserved_points,lifetime_points:account.lifetime_points}:null,
      rewards:rewards.data.filter(reward=>reward.loyalty_program_id===program.loyalty_program_id&&reward.status==='active').map(reward=>({loyalty_reward_id:reward.loyalty_reward_id,name:reward.name,description:reward.description,points_cost:reward.points_cost})).sort((a,b)=>a.points_cost-b.points_cost),
      activity:activity.data.map((row:BuyerLoyaltyTransaction)=>({loyalty_transaction_id:row.loyalty_transaction_id,transaction_type:row.transaction_type,points:row.points,description:row.description,order_id:row.order_id,created_at:row.created_at,earnings:(row.earnings??[]).map(item=>({type:item.type,points:item.points}))}))};
  }

  forget(user:User|undefined){if(user)this.balances.delete(user.user_id);}
}
