import test from 'node:test';
import {readdirSync,readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {FlintError} from '@flintpay/sdk';
import type {CheckoutSession} from '@flintpay/sdk';
import {trustedChallengeUrl,challengeFromError,confirmWithSession,newChallengeId,sessionTag,validProof,challengeOrigin} from '../../src/flint/gift-challenge.ts';
import {readConfig} from '../../src/config.ts';
import {securityHeaders} from '../../src/security/headers.ts';
import {redact} from '../../src/security/log.ts';
const origin='https://checkout.staging.withflintpay.com',url=`${origin}/gift-card-challenge/gccf_fixture.token`;
const error=(details:Record<string,unknown>,status=400,code='GIFT_CARD_CHALLENGE_REQUIRED')=>new FlintError('fixture refusal',{status,code,outcome:'not_applied',retry:'none',error:details});
const errorObject=(code='GIFT_CARD_CHALLENGE_REQUIRED',extra:object={})=>({type:'conflict_error',code,message:'fixture refusal',doc_url:`https://developers.withflintpay.com/docs/errors#${code.toLowerCase()}`,error_source:'integration',remediation:null,request_id:`req_${'0'.repeat(26)}`,...extra});
const reasoned=(reason:string,remediation:object|null=null)=>errorObject('GIFT_CARD_CHALLENGE_REQUIRED',{details:[{code:'GIFT_CARD_CHALLENGE_REQUIRED',message:'fixture refusal',reason,...(remediation?{remediation}:{})}]});
const details=(reason='proof_required',urls=[url],actionType='complete_gift_card_challenge')=>reasoned(reason,{retry:'none',next_actions:urls.map(url=>({action_type:actionType,url}))});
test('U1 exact trusted URLs reject ambiguous serialization, hosts, paths and authority',()=>{
  assert.equal(trustedChallengeUrl(url,origin),url);assert.equal(trustedChallengeUrl('https://checkout.withflintpay.com/gift-card-challenge/token','https://checkout.withflintpay.com'),'https://checkout.withflintpay.com/gift-card-challenge/token');
  for(const raw of [null,42,url.replace('https:','http:'),url.replace('checkout.staging','CHECKOUT.STAGING'),url.replace('checkout.staging.withflintpay.com','checkout.staging.withflintpay.com.evil.example'),url.replace('checkout.staging','api.staging'),url.replace('staging.',''),url.replace('https://','https://user@'),url.replace('.com/','.com:443/'),url+'?x=1',url+'#x',origin+'/gift-card-challenge',origin+'/gift-card-challenge/',origin+'/prefix/gift-card-challenge/token',url+'/extra',origin+'/gift-card-challenge/%74oken',origin+'/gift-card-challenge/'+ 'x'.repeat(257),'x'.repeat(2049)])assert.equal(trustedChallengeUrl(raw,origin),null,String(raw));
});
test('U2 challenge remediation is read directly from Flint error details and fails closed',()=>{
  for(const reason of ['proof_required','proof_rejected'])assert.deepEqual(challengeFromError(error(details(reason)),origin),{kind:'challenge',reason,url});
  const topLevel={...reasoned('proof_required'),remediation:{retry:'none',next_actions:[{action_type:'complete_gift_card_challenge',url}]}};
  assert.deepEqual(challengeFromError(error(topLevel,409),origin),{kind:'challenge',reason:'proof_required',url});
  assert.deepEqual(challengeFromError(error(reasoned('page_origin_required')),origin),{kind:'origin_required'});
  for(const value of [errorObject(),reasoned('future_reason'),{error:details()}])assert.deepEqual(challengeFromError(error(value),origin),{kind:'unavailable',cause:'reason_unknown'});
  for(const value of [details('proof_required',[]),details('proof_required',[url,url]),details('proof_required',[url],'get_order')])assert.deepEqual(challengeFromError(error(value),origin),{kind:'unavailable',cause:'next_action_missing'});
  assert.deepEqual(challengeFromError(error(details('proof_required',['https://evil.example/x'])),origin),{kind:'unavailable',cause:'url_untrusted'});
  assert.deepEqual(challengeFromError(error(details(),503),origin),{kind:'unavailable',cause:'reason_unknown'});
  assert.equal(challengeFromError(new Error('local'),origin),null);assert.equal(challengeFromError(error(details(),400,'OTHER'),origin),null);
});
test('U3 session confirmation binds the current open session and exact URL',async()=>{
  const outcome={kind:'challenge' as const,reason:'proof_required' as const,url},session={checkout_session_id:'session_fixture',status:'open',is_in_recovery:false,gift_card_challenge:{url}};
  assert.deepEqual(await confirmWithSession(outcome,async()=>session as unknown as CheckoutSession,'session_fixture'),outcome);
  for(const patch of [{checkout_session_id:'different'},{status:'closed'},{is_in_recovery:true},{gift_card_challenge:undefined},{gift_card_challenge:{url:url+'different'}}])assert.deepEqual(await confirmWithSession(outcome,async()=>({...session,...patch}) as unknown as CheckoutSession,'session_fixture'),{kind:'unavailable',cause:'session_mismatch'});
  assert.deepEqual(await confirmWithSession(outcome,async()=>{throw error(errorObject('INVALID_CREDENTIAL'),401,'INVALID_CREDENTIAL');},'session_fixture'),{kind:'unavailable',cause:'session_not_open'});
  await assert.rejects(()=>confirmWithSession(outcome,async()=>{throw new Error('unknown read');},'session_fixture'));
});
test('U4 pinned session tag and fresh opaque challenge references',()=>{
  assert.equal(sessionTag('gch_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA','cs_PLACEHOLDER_PINNED_VECTOR'),'CGZN0PgNBeNrKsatRzXixdZjmjeaolCFm462W42PkeU');const ids=Array.from({length:20},newChallengeId);assert.equal(new Set(ids).size,20);for(const id of ids)assert.match(id,/^gch_[A-Za-z0-9_-]{32}$/);
});
test('U5 proof validation is opaque printable ASCII, including its exact size boundaries',()=>{
  for(const raw of ['!', 'x'.repeat(2048)])assert.equal(validProof(raw),true);
  for(const raw of ['', 'x'.repeat(2049),' ', 'x y','x\r','x\n','é',null,42])assert.equal(validProof(raw),false);
});
test('U6 configuration follows Flint page-origin rules and the fixed challenge origin map',()=>{
  const env={FLINT_API_KEY:'flint_test_FIXTURE',FLINT_API_BASE_URL:'https://api.staging.withflintpay.com',APP_ORIGIN:'http://localhost:4100',PORT:'4100'};
  for(const appOrigin of ['http://localhost:3000','http://127.0.0.1:4100','http://shop.localhost:3000','https://shop.example.com'])assert.equal(readConfig({...env,APP_ORIGIN:appOrigin}).appOrigin,appOrigin);
  for(const appOrigin of ['http://[::1]:3000','https://10.0.0.5','https://withflintpay.com','https://shop.withflintpay.com','http://localhost:0','https://'+ 'x'.repeat(64)+'.example.com'])assert.throws(()=>readConfig({...env,APP_ORIGIN:appOrigin}));
  assert.equal(challengeOrigin(env.FLINT_API_BASE_URL),origin);assert.equal(challengeOrigin('https://api.withflintpay.com'),'https://checkout.withflintpay.com');assert.throws(()=>challengeOrigin('https://evil.example'));
});
test('U7 only frame-src admits the configured challenge origin',()=>{
  const headers=securityHeaders({giftChallengeOrigin:origin}),csp=headers['Content-Security-Policy'];assert.equal(csp.split(origin).length,2);assert.match(csp,/frame-ancestors 'none'/);assert.match(csp,new RegExp('frame-src[^;]*'+origin.replaceAll('.','\\.')));assert.equal(csp.includes('*.withflintpay.com'),false);
  for(const directive of ['script-src','connect-src'])assert.equal(csp.split(';').find(part=>part.trim().startsWith(directive))?.includes(origin),false);
});
test('U9 challenge authority is removed from log text',()=>{for(const raw of ['gccp_fixture-proof','gccf_fixture.token','/gift-card-challenge/frame.token'])assert.equal(redact(raw),'[redacted]');});

test('U8 the proof header is built only in the bounded gift challenge module',()=>{
 const visit=(root:URL):string[]=>readdirSync(root,{withFileTypes:true}).flatMap(entry=>{const path=new URL(entry.name+(entry.isDirectory()?'/':''),root);return entry.isDirectory()?visit(path):entry.name.endsWith('.ts')&&readFileSync(path,'utf8').includes('Flint-Gift-Card-Challenge')?[path.pathname]:[];});
 assert.deepEqual(visit(new URL('../../src/',import.meta.url)).map(path=>path.split('/src/')[1]),['flint/gift-challenge.ts']);
});
