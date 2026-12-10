import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applyContact} from '../../src/server/flint/checkouts.ts';
import type {Details} from '../../src/server/flint/checkouts.ts';
import {signupCodeOpenFor} from '../../src/shared/checkout-logic.ts';

const code=(purpose:string,requested?:string)=>({customer_verification_id:'cver_unit',status:'code_sent',purpose,channel:'email',email:'a***@example.com',...(requested?{requested_email:requested}:{})});

test('a new contact email drops the code step sent for the old one',()=>{
  const details:Details={contact:{email:'a@example.com'},verification:code('save_payment_method','a@example.com')};
  applyContact(details,{email:'b@example.com'});
  assert.equal(details.verification,undefined);
  assert.equal(details.contact?.email,'b@example.com');
});

test('the same email, a name or a phone keeps the code step',()=>{
  const details:Details={contact:{email:'a@example.com'},verification:code('save_payment_method','a@example.com')};
  applyContact(details,{email:'A@Example.com '});
  applyContact(details,{phone:'+15125550142'},'Test Buyer');
  assert.equal(details.verification?.requested_email,'a@example.com');
  assert.equal(details.name,'Test Buyer');
});

test('a code step saved before the app recorded its email follows the saved contact email',()=>{
  const kept:Details={contact:{email:'a@example.com'},verification:code('use_saved_payment_methods')};
  applyContact(kept,{email:'a@example.com'});
  assert.ok(kept.verification);
  const dropped:Details={contact:{email:'a@example.com'},verification:code('use_saved_payment_methods')};
  applyContact(dropped,{email:null});
  assert.equal(dropped.verification,undefined);
});

test('a code to confirm a card saved after payment is not tied to the contact email',()=>{
  const details:Details={contact:{email:'a@example.com'},verification:code('confirm_saved_payment_method')};
  applyContact(details,{email:'b@example.com'});
  assert.ok(details.verification);
});

test('Pay reuses a signup code only when it was sent for the email on the page',()=>{
  const state=(verification:unknown)=>({verification}) as unknown as Parameters<typeof signupCodeOpenFor>[0];
  const open={status:'code_sent',purpose:'save_payment_method',masked_email:'a***@example.com',email:'a@example.com'};
  assert.equal(signupCodeOpenFor(state(open),' A@example.com'),true);
  // The buyer switched to another email and its automatic request failed: the old code doesn't count.
  assert.equal(signupCodeOpenFor(state(open),'b@example.com'),false);
  assert.equal(signupCodeOpenFor(state({...open,email:undefined}),'a@example.com'),false);
  assert.equal(signupCodeOpenFor(state({...open,purpose:'use_saved_payment_methods'}),'a@example.com'),false);
  assert.equal(signupCodeOpenFor(state(null),'a@example.com'),false);
});
