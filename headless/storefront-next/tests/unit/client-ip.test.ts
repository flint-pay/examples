import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readConfig} from '../../src/server/config.ts';
import {trustedClientIp,trustedClientIpHeader} from '../../src/server/security/client-ip.ts';

const base={FLINT_API_KEY:'flint_test_FIXTURE',FLINT_API_BASE_URL:'https://api.staging.withflintpay.com',APP_ORIGIN:'http://localhost:4300',PORT:'4300'};

test('the trusted client IP header is off unless configured, and only one plain header name is accepted',()=>{
  assert.equal(readConfig(base).trustedClientIpHeader,undefined);
  assert.equal(readConfig({...base,TRUSTED_CLIENT_IP_HEADER:'CF-Connecting-IP'}).trustedClientIpHeader,'cf-connecting-ip');
  assert.equal(trustedClientIpHeader('  '),undefined);
  for(const bad of ['x-forwarded-for','Forwarded','cf connecting ip','x-real-ip,cf-connecting-ip'])assert.throws(()=>readConfig({...base,TRUSTED_CLIENT_IP_HEADER:bad}),/TRUSTED_CLIENT_IP_HEADER/,bad);
});

test('a trusted header counts only when it holds one IP address',()=>{
  assert.equal(trustedClientIp('203.0.113.7'),'203.0.113.7');
  assert.equal(trustedClientIp(' 2001:db8::1 '),'2001:db8::1');
  for(const bad of [null,undefined,'','unknown','203.0.113.7, 198.51.100.2','203.0.113.7:443'])assert.equal(trustedClientIp(bad),undefined,String(bad));
});
