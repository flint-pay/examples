import {errors} from '@flintpay/node';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client,SdkError} from '@flintpay/node';
import type {CustomerAccountSettings} from '@flintpay/node';
import {runSetup} from '../../scripts/setup.ts';
import {readConfig} from '../../src/config.ts';
const config=readConfig({FLINT_API_KEY:'flint_test_PLACEHOLDER',FLINT_API_BASE_URL:'https://api.staging.withflintpay.com',APP_ORIGIN:'http://localhost:4200',PORT:'4200',FLINT_SANDBOX_ID:'sandbox_example'});
type Write={customer_account:CustomerAccountSettings|null;expected_version:number|number};
function localApi(initial:CustomerAccountSettings|null={mode:'flint_hosted'}){
  let account=initial??undefined,version=1,writes=0,lose:'before'|'after'|undefined,loseRead=false,normalize=false,beforeUpdate:((body:Write,key:string)=>void)|undefined;
  const attempts:{body:Write;key:string}[]=[],cache=new Map<string,{body:string;response:string}>();
  const request_id=`req_${'0'.repeat(26)}`,headers={'Content-Type':'application/json','Flint-Mode':'test','Flint-Sandbox-ID':'sandbox_example'};
  const resource=()=>({merchant_id:'mer_example',created_at:'2000-01-01T00:00:00Z',updated_at:'2000-01-01T00:00:00Z',settings_id:'settings_example',settings_scope:'merchant',tax_identity:null,checkout:{default_delivery_methods:{mode:'all_active'}},version,...(account?{customer_account:account}:{})});
  const client=new Client({baseUrl:config.apiBaseUrl,maxAttempts:1,transport:async(input,init)=>{
    const path=new URL(String(input)).pathname;
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer flint_test_PLACEHOLDER');
    const requirements={currently_due:[],eventually_due:[],past_due:[],pending_verification:[],upcoming_due:[],errors:[]};
    if(path==='/v1/merchant')return new Response(JSON.stringify({data:{created_at:'2000-01-01T00:00:00Z',updated_at:'2000-01-01T00:00:00Z',merchant_id:'mer_example',organization_id:'org_example',email:'merchant@example.invalid',status:'active',payments_account:{owner:'flint'},version:1,readiness:{capabilities:[{capability:'accept_card_payments',domain:'payments',status:'ready',next_actions:[],requirements}],payments:{status:'ready',next_actions:[]},payouts:{status:'ready',next_actions:[]},recommendations:[],requirements,observed_at:'2026-01-01T00:00:00Z'}},request_id}),{headers});
    assert.equal(path,'/v1/settings');
    if(init?.method==='GET'){if(loseRead){loseRead=false;throw new Error('Synthetic readback loss');}return new Response(JSON.stringify({data:resource(),request_id}),{headers});}
    const body=JSON.parse(String(init?.body)) as Write,key=new Headers(init?.headers).get('Idempotency-Key')!;
    assert.ok(key);attempts.push({body,key});beforeUpdate?.(body,key);
    const replay=cache.get(key);
    if(replay){assert.equal(JSON.stringify(body),replay.body,'Idempotency retries must keep the exact request');return new Response(replay.response,{headers});}
    if(lose==='before'){lose=undefined;throw new Error('Synthetic transport loss before commit');}
    if(String(body.expected_version)!==String(version))return new Response(JSON.stringify({error:{type:'conflict_error',code:'VERSION_CONFLICT',message:'Synthetic version conflict',doc_url:'https://developers.withflintpay.com/docs/errors#version_conflict',error_source:'integration',remediation:null,request_id}}),{status:409,headers});
    writes++;version++;account=body.customer_account??undefined;
    if(normalize&&account)account={buyer_capabilities:{cancellation_timing:'end_of_period'},...account};
    const response=JSON.stringify({data:resource(),request_id});cache.set(key,{body:JSON.stringify(body),response});
    if(lose==='after'){lose=undefined;throw new Error('Synthetic transport loss after commit');}
    return new Response(response,{headers});
  }});
  return {client,attempts,writes:()=>writes,account:()=>account,loseNext:(when:'before'|'after')=>{lose=when;},loseNextRead:()=>{loseRead=true;},normalize:()=>{normalize=true;},beforeUpdate:(fn:typeof beforeUpdate)=>{beforeUpdate=fn;},interfere:()=>{account={...account,merchant_account_url:'http://localhost:4300'};version++;},bumpVersion:()=>{version++;}};
}
function tempSnapshot(){const dir=mkdtempSync(join(tmpdir(),'account-setup-'));return {path:join(dir,'snapshot.json'),close:()=>rmSync(dir,{recursive:true,force:true})};}
function saved(path:string){return JSON.parse(readFileSync(path,'utf8'));}
test('setup snapshots before each write, retains permissions and restores existing state once',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});
  assert.equal((await runSetup(api.client,config,[])).mode,'dryrun');assert.equal(api.writes(),0);
  api.beforeUpdate(()=>{const snapshot=saved(temp.path);assert.equal(snapshot.previous.mode,'flint_hosted');assert.equal(snapshot.state,api.writes()===0?'prepared':'restoring');});
  await runSetup(api.client,config,['--apply','--snapshot='+temp.path]);assert.equal(api.account()?.mode,'merchant_hosted');assert.equal(statSync(temp.path).mode&0o777,0o600);
  assert.equal(saved(temp.path).state,'applied');
  await runSetup(api.client,config,['--restore='+temp.path]);assert.equal(api.account()?.mode,'flint_hosted');assert.equal(api.writes(),2);
  await runSetup(api.client,config,['--restore='+temp.path]);assert.equal(api.writes(),2);
});
test('absent customer_account snapshots explicit absence and restores it with the published SDK',async t=>{
  const temp=tempSnapshot(),api=localApi(null);
  t.after(async()=>{await api.client.close();temp.close();});
  const dryrun=await runSetup(api.client,config,[]);assert.equal(dryrun.setupNeeded,true);assert.equal(dryrun.previous_mode,undefined);assert.equal(dryrun.changes?.mode,'merchant_hosted');
  api.beforeUpdate(()=>{const snapshot=saved(temp.path);assert.equal(snapshot.previous,null);assert.equal(snapshot.state,api.writes()===0?'prepared':'restoring');});
  await runSetup(api.client,config,['--apply','--snapshot='+temp.path]);
  assert.equal(saved(temp.path).previous,null);assert.equal(saved(temp.path).state,'applied');assert.equal(api.account()?.mode,'merchant_hosted');assert.equal(api.writes(),1);
  api.loseNext('after');await assert.rejects(runSetup(api.client,config,['--restore='+temp.path]),error=>error instanceof SdkError&&error.outcome==='unknown');
  assert.equal(saved(temp.path).state,'restoring');assert.equal(api.account(),undefined);assert.equal(api.attempts[1]!.body.customer_account,null);
  await runSetup(api.client,config,['--restore='+temp.path]);assert.deepEqual(api.attempts[1],api.attempts[2]);assert.equal(saved(temp.path).state,'restored');assert.equal(api.account(),undefined);assert.equal(api.writes(),2);
  await runSetup(api.client,config,['--restore='+temp.path]);assert.equal(api.attempts.length,3);assert.equal(api.writes(),2);
});
test('published SDK sends explicit null clearing and serializes expected_version numerically',async()=>{
  let calls=0;const client=new Client({baseUrl:config.apiBaseUrl,maxAttempts:1,transport:async(input,init)=>{
    calls++;assert.equal(new URL(String(input)).pathname,'/v1/settings');assert.equal(init?.method,'PATCH');
    assert.deepEqual(JSON.parse(String(init?.body)),{expected_version:1,customer_account:null});
    assert.equal(new Headers(init?.headers).get('Idempotency-Key'),'example-clear-key');
    return new Response(JSON.stringify({data:{merchant_id:'mer_example',created_at:'2000-01-01T00:00:00Z',updated_at:'2000-01-01T00:00:00Z',settings_id:'settings_example',settings_scope:'merchant',tax_identity:null,checkout:{default_delivery_methods:{mode:'all_active'}},version:2},request_id:`req_${'0'.repeat(26)}`}),{headers:{'Content-Type':'application/json','Flint-Mode':'test','Flint-Sandbox-ID':'sandbox_example'}});
  }});
  try{
    const restored=await client.settings.update({expected_version:1,customer_account:null},{apiKey:'flint_test_PLACEHOLDER',idempotencyKey:'example-clear-key'});
    assert.equal(restored.customer_account,undefined);assert.equal(restored.version,2);assert.equal(calls,1);
  }finally{await client.close();}
});
test('lost apply responses resume the original request and key with one settings change',async t=>{
  for(const when of ['before','after'] as const){
    const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});api.loseNext(when);
    await assert.rejects(runSetup(api.client,config,['--apply','--snapshot='+temp.path]),error=>error instanceof SdkError&&error.outcome==='unknown');
    assert.equal(saved(temp.path).state,'prepared');
    await runSetup(api.client,config,['--resume='+temp.path]);assert.equal(api.writes(),1);assert.deepEqual(api.attempts[0],api.attempts[1]);assert.equal(saved(temp.path).state,'applied');
    await runSetup(api.client,config,['--resume='+temp.path]);assert.equal(api.attempts.length,2);
  }
});
test('lost restoration response replays the persisted expected_version despite a later unrelated settings change',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});
  await runSetup(api.client,config,['--apply','--snapshot='+temp.path]);api.loseNext('after');
  await assert.rejects(runSetup(api.client,config,['--restore='+temp.path]));
  assert.equal(saved(temp.path).state,'restoring');assert.equal(saved(temp.path).restore_expected_version,2);assert.equal(api.account()?.mode,'flint_hosted');
  api.bumpVersion();await runSetup(api.client,config,['--restore='+temp.path]);assert.equal(api.writes(),2);assert.deepEqual(api.attempts[1],api.attempts[2]);assert.equal(saved(temp.path).state,'restored');
});
test('restore first resolves an unknown apply with its original key',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});api.loseNext('after');
  await assert.rejects(runSetup(api.client,config,['--apply','--snapshot='+temp.path]));
  await runSetup(api.client,config,['--restore='+temp.path]);assert.equal(api.writes(),2);assert.deepEqual(api.attempts[0],api.attempts[1]);assert.equal(api.account()?.mode,'flint_hosted');assert.equal(saved(temp.path).state,'restored');
});
test('setup refuses an unpinned target and never overwrites intervening account changes, including after restoration',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});
  await assert.rejects(runSetup(api.client,{...config,sandboxGuard:undefined},['--apply']));assert.equal(api.writes(),0);
  await runSetup(api.client,config,['--apply','--snapshot='+temp.path]);api.interfere();
  await assert.rejects(runSetup(api.client,config,['--restore='+temp.path]),/changed since setup/);
  await assert.rejects(runSetup(api.client,config,['--resume='+temp.path]),/changed since setup/);assert.equal(api.writes(),1);
});
test('prepared apply and in-flight restore preserve their request on version conflict and do not overwrite racing edits',async t=>{
  for(const operation of ['apply','restore'] as const){
    const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});
    if(operation==='restore')await runSetup(api.client,config,['--apply','--snapshot='+temp.path]);
    api.beforeUpdate(()=>{api.beforeUpdate(undefined);api.interfere();});
    await assert.rejects(runSetup(api.client,config,operation==='apply'?['--apply','--snapshot='+temp.path]:['--restore='+temp.path]),error=>error instanceof SdkError&&error instanceof errors.ConflictError);
    assert.equal(saved(temp.path).state,operation==='apply'?'prepared':'restoring');assert.equal(api.writes(),operation==='apply'?0:1);assert.equal(api.account()?.merchant_account_url,'http://localhost:4300');
    const attempts=api.attempts.length;
    await assert.rejects(runSetup(api.client,config,[(operation==='apply'?'--resume=':'--restore=')+temp.path]),/changed since setup/);assert.equal(api.attempts.length,attempts);
  }
});
test('a completed restoration refuses later drift without issuing a write',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});
  await runSetup(api.client,config,['--apply','--snapshot='+temp.path]);await runSetup(api.client,config,['--restore='+temp.path]);api.interfere();
  await assert.rejects(runSetup(api.client,config,['--restore='+temp.path]),/changed since restoration/);assert.equal(api.writes(),2);
});
test('a lost apply readback resumes from its recorded response and verifies without another write',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});
  api.beforeUpdate(()=>{api.beforeUpdate(undefined);api.loseNextRead();});
  await assert.rejects(runSetup(api.client,config,['--apply','--snapshot='+temp.path]));assert.equal(saved(temp.path).state,'applied');
  await runSetup(api.client,config,['--resume='+temp.path]);assert.equal(api.writes(),1);assert.equal(api.attempts.length,1);
});
test('unknown apply recovery allows response defaults but uses the original write and verifies the full readback',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});api.normalize();api.loseNext('after');
  await assert.rejects(runSetup(api.client,config,['--apply','--snapshot='+temp.path]));
  await runSetup(api.client,config,['--resume='+temp.path]);assert.equal(api.writes(),1);assert.deepEqual(api.attempts[0],api.attempts[1]);assert.equal(saved(temp.path).applied.buyer_capabilities.cancellation_timing,'end_of_period');
});
test('two restoration processes cannot update one snapshot concurrently',async t=>{
  const temp=tempSnapshot(),api=localApi();t.after(async()=>{await api.client.close();temp.close();});
  await runSetup(api.client,config,['--apply','--snapshot='+temp.path]);
  const outcomes=await Promise.allSettled([runSetup(api.client,config,['--restore='+temp.path]),runSetup(api.client,config,['--restore='+temp.path])]);
  assert.equal(outcomes.filter(result=>result.status==='fulfilled').length,1);const failure=outcomes.find(result=>result.status==='rejected');assert.ok(failure&&failure.status==='rejected');assert.match(failure.reason.message,/Snapshot is locked/);assert.equal(api.writes(),2);assert.equal(saved(temp.path).state,'restored');
});
