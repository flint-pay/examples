import type {Flint,CreateProductRequest,CreateDeliveryMethodRequest,CreatePromotionRequest,CreateLoyaltyProgramRequest,CreateLoyaltyRewardRequest,Product,Location,DeliveryMethod,DeliveryLocationSet,SubscriptionPlan,Promotion,PromotionCode,LoyaltyProgram,LoyaltyReward} from '@flintpay/sdk';
import {FlintError} from '@flintpay/sdk';
import {mkdirSync,writeFileSync,chmodSync,existsSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {readConfig} from '../src/server/config.ts';
import {createClient} from '../src/server/flint/client.ts';
import {createAuth} from '../src/server/flint/auth.ts';
import type {Auth} from '../src/server/flint/auth.ts';
import {preflight} from '../src/server/flint/preflight.ts';
import {Store} from '../src/server/store/db.ts';
import {facts,unknownOutcome} from '../src/server/flint/errors.ts';

export const catalogProducts=[
  {slug:'house-blend',name:'House blend coffee, 12 oz',product_type:'physical',amount:1800},
  {slug:'stoneware-mug',name:'Stoneware mug',product_type:'physical',amount:2400},
  {slug:'travel-mug',name:'Insulated travel mug',product_type:'physical',amount:3800},
  {slug:'pour-over-kit',name:'Pour-over brewing kit',product_type:'physical',amount:6800},
  {slug:'burr-grinder',name:'Burr grinder',product_type:'physical',amount:14500},
  {slug:'brewing-class',name:'Online brewing class',product_type:'service',amount:3500}
] as const;
export const catalogPlans=[
  {slug:'coffee-club-monthly',name:'Coffee club, monthly',trial:undefined},
  {slug:'coffee-club-trial',name:'Coffee club with a 14-day free trial',trial:14}
] as const;
type PaymentOption='card'|'ach_debit'|'affirm'|'apple_pay'|'google_pay';
const catalog='cedar-and-stone';
const metadata=(slug:string)=>({example_catalog:catalog,example_slug:slug});
export function productInput(item:typeof catalogProducts[number]):CreateProductRequest{
  const common={name:item.name,product_type:item.product_type,status:'active' as const,external_reference_id:`examples-${item.slug}`,metadata:metadata(item.slug)};
  const price={amount:item.amount,currency:'USD'};
  if(item.slug!=='house-blend')return {...common,variant_mode:'simple',default_variant:{unit_price_money:price,status:'active'}};
  return {...common,variant_mode:'optioned',options:[{name:'Grind',values:[{value:'Whole bean'},{value:'Ground'}]}],variants:[
    {name:'Whole bean',unit_price_money:price,status:'active',selected_options:[{option_name:'Grind',value:'Whole bean'}]},
    {name:'Ground',unit_price_money:price,status:'active',selected_options:[{option_name:'Grind',value:'Ground'}]}
  ]};
}
export function deliveryInputs(locationId:string,setId:string):CreateDeliveryMethodRequest[]{
  return [
    {name:'Standard shipping',type:'shipment',status:'active',metadata:metadata('standard-shipping'),configuration:{origin:{type:'fixed_location',location_id:locationId},eligibility:{country:{values:['US']}},pricing:{type:'fixed',fixed:{currency_options:{USD:{amount:900,currency:'USD'}}}},estimate:{type:'transit_time',transit_time:{handling_days:{minimum:1,maximum:1},transit_days:{minimum:2,maximum:5}}},public_details:{service_level:'standard'}}},
    {name:'Pickup at the roastery',type:'pickup',status:'active',metadata:metadata('roastery-pickup'),configuration:{origin:{type:'pickup_location_collection',delivery_location_set_id:setId},pricing:{type:'fixed',fixed:{currency_options:{USD:{amount:0,currency:'USD'}}}},public_details:{pickup_mode:'in_store'}}}
  ];
}
export function welcomePromotionInput():CreatePromotionRequest{
  return {name:'Welcome discount',display_name:'Welcome discount',discount_class:'order',redemption_type:'code',application_method:{type:'percent_off',percent_off:10},codes:[{code:'WELCOME10',metadata:metadata('welcome10')}],metadata:metadata('welcome10')};
}
export function validateWelcomeCodes(codes:readonly Pick<PromotionCode,'promotion_id'|'status'>[],promotionId?:string):void{
  if(codes.some(code=>code.promotion_id!==promotionId))throw new Error('WELCOME10 belongs to another promotion. Choose a dedicated sandbox for this sample.');
  if(codes.some(code=>code.promotion_id===promotionId&&code.status!=='active'))throw new Error('WELCOME10 exists but is not active. Activate the example promotion code before setup.');
}
export function deterministicKey(sandboxId:string,resource:string):string{return `examples-headless-storefront-${sandboxId}-${resource}-v1`;}
export function owned<T extends {metadata?:Record<string,string>}>(rows:T[],slug:string):T|undefined{
  const matches=rows.filter(row=>row.metadata?.example_catalog===catalog&&row.metadata.example_slug===slug);
  if(matches.length>1)throw new Error(`More than one example resource uses ${slug}. Resolve the duplicate before setup.`);
  return matches[0];
}
async function collect<T>(rows:AsyncIterable<T>):Promise<T[]>{const result:T[]=[];for await(const row of rows)result.push(row);return result;}
type Snapshot={locations:Location[];sets:DeliveryLocationSet[];methods:DeliveryMethod[];products:Product[];plans:SubscriptionPlan[];promotions:Promotion[];programs:LoyaltyProgram[];rewards:LoyaltyReward[];loyalty:boolean};
async function inventory(client:Flint,auth:Auth):Promise<Snapshot>{
  const [locations,sets,methods,products,plans,promotions]=await Promise.all([
    collect(client.locations.list({page_size:100},auth.merchant())),collect(client.deliveryLocationSets.list({page_size:100},auth.merchant())),
    collect(client.deliveryMethods.list({page_size:100},auth.merchant())),collect(client.products.list({page_size:100},auth.merchant())),
    collect(client.subscriptionPlans.list({page_size:100},auth.merchant())),collect(client.promotions.list({page_size:100},auth.merchant()))
  ]);
  // Loyalty is optional: a key without the loyalty scopes still sets up the rest of the store.
  let loyalty=true;
  const unavailable=(error:unknown):never[]=>{if(loyaltyScopeMissing(error)){loyalty=false;return [];}throw error;};
  const [programs,rewards]=await Promise.all([
    collect(client.loyaltyPrograms.list({status:['active','inactive'],page_size:100},auth.merchant())).catch(unavailable),
    collect(client.loyaltyRewards.list({status:['active','inactive'],page_size:100},auth.merchant())).catch(unavailable)
  ]);
  return {locations,sets,methods,products,plans,promotions,programs,rewards,loyalty};
}
/** A key without the loyalty scopes: setup skips Bean Club and sets up the rest of the store. */
export function loyaltyScopeMissing(error:unknown):boolean{return error instanceof FlintError&&[401,403].includes(error.status??0);}
const LOYALTY_SKIPPED='Skipping Bean Club: the API key lacks the loyalty scopes. Add commerce.loyalty.read and commerce.loyalty.write to set it up.';
type Probe={name:string;idempotency_key:string;resource_id:string|null};
async function probe<T>(store:Store,name:string,create:(key:string)=>Promise<T>,id:(response:T)=>string,cleanup:(id:string,key:string)=>Promise<unknown>,unavailable:(error:FlintError)=>boolean):Promise<boolean>{
  let job=store.get<Probe>('SELECT * FROM setup_probes WHERE name=?',name);
  if(!job){store.run('INSERT INTO setup_probes VALUES(?,?,NULL)',name,`examples-probe-${randomUUID()}`);job=store.get<Probe>('SELECT * FROM setup_probes WHERE name=?',name)!;}
  try{
    let resourceId=job.resource_id;
    if(!resourceId){resourceId=id(await create(job.idempotency_key));store.run('UPDATE setup_probes SET resource_id=? WHERE name=?',resourceId,name);job.resource_id=resourceId;}
    await cleanup(resourceId,`${job.idempotency_key}-cleanup`);store.run('DELETE FROM setup_probes WHERE name=?',name);return true;
  }catch(error){
    if(error instanceof FlintError&&unavailable(error)&&!job.resource_id){store.run('DELETE FROM setup_probes WHERE name=?',name);return false;}
    if(!unknownOutcome(error)&&!job.resource_id)store.run('DELETE FROM setup_probes WHERE name=?',name);
    throw error;
  }
}
export type DefaultDeliveryMethods={mode:'all_active'}|{mode:'listed';delivery_method_ids:string[]};
export function checkoutDefaults(methodIds:string[],enabled:PaymentOption[]){
  return {default_delivery_methods:{mode:'listed' as const,delivery_method_ids:methodIds},enabled_payment_options:enabled};
}
// Bean Club: 1 bean per $1 of goods on paid orders, 250 beans for joining, and two rewards. A first order earns
// enough to redeem on the second. Customers join on their first paid order, Flint's default.
export function loyaltyProgramInput():CreateLoyaltyProgramRequest{
  return {name:'Bean Club',status:'inactive',points_name:{singular:'bean',plural:'beans'},automatic_enrollment_enabled:true,
    earning_rules:[{type:'spend',points:1,spend_money:{amount:100,currency:'USD'}},{type:'enrollment',points:250}],metadata:metadata('bean-club')};
}
export const loyaltyRewardItems=[
  {slug:'reward-5-off',name:'$5 off your order',points_cost:250,amount:500},
  {slug:'reward-10-off',name:'$10 off your order',points_cost:450,amount:1000}
] as const;
export function loyaltyRewardInput(programId:string,item:typeof loyaltyRewardItems[number]):CreateLoyaltyRewardRequest{
  return {loyalty_program_id:programId,name:item.name,points_cost:item.points_cost,type:'discount',discount:{application_method:{type:'amount_off',amount_off_money:{amount:item.amount,currency:'USD'}}},metadata:metadata(item.slug)};
}
/** Creates Bean Club and its rewards, then switches it on. A program this setup didn't create is left alone. */
async function setupLoyalty(client:Flint,auth:Auth,existing:Snapshot,apply:boolean,key:(resource:string)=>string):Promise<string>{
  if(!existing.loyalty){console.warn(LOYALTY_SKIPPED);return 'skipped: key lacks loyalty scopes';}
  try{return await createLoyalty(client,auth,existing,apply,key);}
  catch(error){if(!loyaltyScopeMissing(error))throw error;console.warn(LOYALTY_SKIPPED);return 'skipped: key lacks loyalty scopes';}
}
async function createLoyalty(client:Flint,auth:Auth,existing:Snapshot,apply:boolean,key:(resource:string)=>string):Promise<string>{
  const ours=owned(existing.programs,'bean-club');
  const other=existing.programs.find(program=>program!==ours);
  if(!ours&&other){console.info(`Keep loyalty program ${other.name}: this sandbox already runs one, and it isn't Bean Club. The store shows it as it is.`);return 'another program';}
  const input=loyaltyProgramInput();
  if(ours)console.info(`Keep bean-club: already tagged as ${catalog}.`);
  else console.info(`${apply?'Create':'Would create'} bean-club: ${JSON.stringify(input)}`);
  let program=ours??(apply?await client.loyaltyPrograms.create(input,auth.merchant(key('bean-club'))):undefined);
  const programId=program?.loyalty_program_id??'<bean club program>';
  for(const item of loyaltyRewardItems){
    const reward=owned(existing.rewards.filter(row=>row.loyalty_program_id===programId),item.slug);
    const rewardInput=loyaltyRewardInput(programId,item);
    if(reward){console.info(`Keep ${item.slug}: already tagged as ${catalog}.`);if(reward.status!=='active')console.info(`${item.slug} is ${reward.status}. Activate it in the dashboard to offer it.`);continue;}
    console.info(`${apply?'Create':'Would create'} ${item.slug}: ${JSON.stringify(rewardInput)}`);
    if(apply&&program)await client.loyaltyRewards.create(rewardInput,auth.merchant(key(item.slug)));
  }
  if(!program||program.status==='inactive'){
    console.info(`${apply?'Switch':'Would switch'} Bean Club on: status active.`);
    if(apply&&program)program=await client.loyaltyPrograms.update(program.loyalty_program_id,{status:'active',expected_version:program.version},auth.merchant(key(`bean-club-active-${program.version}`)));
  }
  return program?.status==='active'?'active':apply?program?.status??'not created':'run --apply';
}
export function affirmReady(capabilities:readonly {capability:string;status:string}[]):boolean{return capabilities.some(capability=>capability.capability==='accept_affirm_payments'&&capability.status==='ready');}
export async function setup(args:string[]=process.argv.slice(2)){
  if(args.some(arg=>!['--apply','--check'].includes(arg)))throw new Error('Use --apply to create the sample store or --check to run readiness probes.');
  const apply=args.includes('--apply');const check=args.includes('--check');const config=readConfig();
  if(!config.sandboxGuard)throw new Error('Set FLINT_SANDBOX_ID before running setup.');
  const client=createClient(config.apiBaseUrl,config.sandboxGuard);const auth=createAuth(config.apiKey);const ready=await preflight(client,auth,config);
  const store=new Store(resolve(dirname(config.appDatabasePath),'setup.sqlite'));
  store.db.exec('CREATE TABLE IF NOT EXISTS setup_probes(name TEXT PRIMARY KEY,idempotency_key TEXT NOT NULL,resource_id TEXT); CREATE TABLE IF NOT EXISTS setup_readiness(sandbox_id TEXT PRIMARY KEY,ach INTEGER NOT NULL,affirm INTEGER NOT NULL,tax INTEGER NOT NULL,checked_at INTEGER NOT NULL)');
  try{await store.locked(`setup:${ready.sandboxId}`,async()=>{
    const existing=await inventory(client,auth);const settings=await client.settings.get(undefined,auth.merchant());
    const existingPromotion=owned(existing.promotions,'welcome10');
    validateWelcomeCodes(await collect(client.promotionCodes.list({code:'WELCOME10',page_size:100},auth.merchant())),existingPromotion?.promotion_id);
    const affirm=affirmReady((await client.merchant.get(undefined,auth.merchant())).readiness.capabilities);
    let ach=false;let tax=false;
    const last=store.get<{ach:number;affirm:number;tax:number;checked_at:number}>('SELECT * FROM setup_readiness WHERE sandbox_id=?',ready.sandboxId);
    if(last&&last.checked_at>Date.now()-24*60*60_000){ach=!!last.ach;tax=!!last.tax;}
    if(check){
      console.info('Readiness probes create a $2.00 ACH payment intent and a service order, then cancel or close them.');
      ach=await probe(store,'ach',key=>client.paymentIntents.create({amount_money:{amount:200,currency:'USD'},payment_options:['ach_debit'],transaction_purpose:'goods',metadata:{example_probe:'true'}},auth.merchant(key)),response=>{
        if(typeof response.payment_intent_id!=='string'||!response.payment_intent_id)throw new Error('Missing payment intent ID');
        return response.payment_intent_id;
      },(id,key)=>client.paymentIntents.cancel(id,{cancellation_reason:'abandoned'},auth.merchant(key)),error=>error.code==='PAYMENT_OPTION_UNAVAILABLE');
      tax=await probe(store,'tax',key=>client.orders.create({line_items:[{type:'custom',name:'Automatic tax readiness probe',tax:{line_item_tax_category:'services'},fulfillment:{requirement:'none'},unit_price_money:{amount:200,currency:'USD'},quantity:1}],tax:{enabled:true},metadata:{example_probe:'true'}},auth.merchant(key)),response=>response.order_id,(id,key)=>client.orders.close(id,{},auth.merchant(key)),error=>error.code==='ACTION_NOT_ALLOWED'&&facts(error).reason==='configuration_required');
      store.run('INSERT OR REPLACE INTO setup_readiness VALUES(?,?,?,?,?)',ready.sandboxId,Number(ach),Number(affirm),Number(tax),Date.now());
    }
    const key=(resource:string)=>deterministicKey(ready.sandboxId,resource);
    async function resource<T>(slug:string,current:T|undefined,input:unknown,create:()=>Promise<T>):Promise<T|undefined>{
      if(current){console.info(`Keep ${slug}: already tagged as ${catalog}.`);return current;}
      console.info(`${apply?'Create':'Would create'} ${slug}: ${JSON.stringify(input)}`);return apply?create():undefined;
    }
    const locationInput={name:'Cedar & Stone Roastery',address:{line1:'400 Congress Ave',city:'Austin',state:'TX',postal_code:'78701',country:'US'},timezone:'America/Chicago',status:'active' as const,metadata:metadata('roastery')};
    const location=await resource('roastery',owned(existing.locations,'roastery'),locationInput,()=>client.locations.create(locationInput,auth.merchant(key('roastery'))));
    const setInput={name:'Roastery pickup locations',configuration:{location_ids:[location?.location_id??'<roastery location>']},metadata:metadata('roastery-locations')};
    const set=await resource('roastery-locations',owned(existing.sets,'roastery-locations'),setInput,()=>client.deliveryLocationSets.create(setInput,auth.merchant(key('roastery-locations'))));
    const methodInputs=deliveryInputs(location?.location_id??'<roastery location>',set?.delivery_location_set_id??'<pickup location set>');const methodIds:string[]=[];
    for(const input of methodInputs){const slug=input.metadata!.example_slug!;const method=await resource(slug,owned(existing.methods,slug),input,()=>client.deliveryMethods.create(input,auth.merchant(key(slug))));if(method){if(method.status!=='active')throw new Error(`${slug} must be active before it becomes a checkout default.`);methodIds.push(method.delivery_method_id);}}
    for(const item of catalogProducts){const input=productInput(item);const product=await resource(item.slug,owned(existing.products,item.slug),input,()=>client.products.create(input,auth.merchant(key(item.slug))));if(product&&product.status!=='active')throw new Error(`${item.slug} exists but is not active. Activate it before setup.`);}
    for(const item of catalogPlans){const input={name:item.name,billing_interval:'monthly' as const,billing_interval_count:1,currency:'USD',line_items:[{type:'custom' as const,name:'Monthly coffee club',unit_price_money:{amount:2200 as const,currency:'USD'},quantity:1}],...(item.trial?{trial_period_days:item.trial}:{}),metadata:metadata(item.slug)};const plan=await resource(item.slug,owned(existing.plans,item.slug),input,()=>client.subscriptionPlans.create(input,auth.merchant(key(item.slug))));if(plan&&plan.status!=='active')throw new Error(`${item.slug} exists but is not active. Activate it before setup.`);}
    const promotionInput=welcomePromotionInput();
    const promotion=await resource('welcome10',existingPromotion,promotionInput,()=>client.promotions.create(promotionInput,auth.merchant(key('welcome10'))));
    const codes=await collect(client.promotionCodes.list({code:'WELCOME10',page_size:100},auth.merchant()));
    validateWelcomeCodes(codes,promotion?.promotion_id);
    if(!codes.some(code=>code.promotion_id===promotion?.promotion_id)){
      console.info(`${apply?'Create':'Would create'} promotion code WELCOME10.`);
      if(apply&&promotion)await client.promotionCodes.create({promotion_id:promotion.promotion_id,code:'WELCOME10',metadata:metadata('welcome10')},auth.merchant(key('welcome10-code')));
    }
    const loyalty=await setupLoyalty(client,auth,existing,apply,key);
    const checkedAffirm=affirm&&(check||!!last?.affirm&&last.checked_at>Date.now()-24*60*60_000);
    const enabled=[...new Set([...(settings.checkout?.enabled_payment_options??[]).filter(option=>!['ach_debit','affirm'].includes(option)),'card','apple_pay','google_pay',...(ach?['ach_debit']:[]),...(checkedAffirm?['affirm']:[])])];
    const checkout=checkoutDefaults(apply?methodIds:['<standard shipping>','<roastery pickup>'],enabled as PaymentOption[]);
    console.info(`Previous checkout settings: ${JSON.stringify({default_delivery_methods:settings.checkout?.default_delivery_methods??null,enabled_payment_options:settings.checkout?.enabled_payment_options??[]})}`);
    console.info(`${apply?'Set':'Would set'} checkout defaults: ${JSON.stringify(checkout)}`);
    if(apply){
      const snapshotPath=resolve(dirname(config.appDatabasePath),`setup-checkout-${ready.sandboxId}.json`);mkdirSync(dirname(snapshotPath),{recursive:true,mode:0o700});
      if(!existsSync(snapshotPath)){writeFileSync(snapshotPath,JSON.stringify({sandbox_id:ready.sandboxId,checkout:settings.checkout,version:settings.version},null,2),{mode:0o600});chmodSync(snapshotPath,0o600);}
      const settingsInput={checkout,expected_version:settings.version};const settingsHash=createHash('sha256').update(JSON.stringify(settingsInput)).digest('hex').slice(0,24);
      await client.settings.update(settingsInput,auth.merchant(key(`settings-${settingsHash}`)));
      console.info(`Previous checkout settings saved to ${snapshotPath}.`);
    }
    const domains=await collect(client.paymentMethodDomains.list({page_size:100},auth.merchant()));
    console.table({cards:{ready:ready.cards},Affirm:{ready:affirm?'enabled':'unavailable'},ACH:{ready:ach?'probe passed':check?'unavailable':'run --check'},automatic_tax:{ready:tax?'probe passed':check?'connection required':'run --check'},delivery_methods:{ready:methodIds.length===2?'configured':apply?'created':'run --apply'},catalog:{ready:existing.products.filter(row=>row.metadata?.example_catalog===catalog).length===catalogProducts.length?'configured':apply?'created':'run --apply'},loyalty:{ready:loyalty},payment_method_domain:{ready:domains.some(domain=>domain.domain_name===new URL(config.appOrigin).hostname)?'registered':'register an HTTPS domain for wallets'}});
    if(!apply)console.info('Dry run complete. Use npm run setup -- --apply to create resources and update sandbox checkout settings.');
  });}finally{store.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{await setup();}catch(error){console.error(error instanceof FlintError?`Setup failed: ${error.code??error.name}${error.requestId?` (request ${error.requestId})`:''}`:error instanceof Error?error.message:'Setup failed');process.exitCode=1;}
}
