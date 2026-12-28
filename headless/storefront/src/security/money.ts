import {LocalError} from '../flint/errors.ts';
import type {Money} from '@flintpay/sdk';
export function moneyEqual(a:Money,b:Money):boolean{return a.currency===b.currency&&Number.isSafeInteger(a.amount)&&a.amount===b.amount;}
export function decimalMinor(value:string):number {
  if(!/^\d{1,9}(\.\d{1,2})?$/.test(value))throw new Error('invalid_amount');
  const [whole,fraction='']=value.split('.');return Number(whole)*100+Number(fraction.padEnd(2,'0'));
}
export function formatMoney(money:Money):string {
  const units=new Intl.NumberFormat('en-US',{style:'currency',currency:money.currency});
  const amount=BigInt(money.amount);const digits=units.resolvedOptions().maximumFractionDigits??2;
  const scale=10n**BigInt(digits);const negative=amount<0n;const absolute=negative?-amount:amount;
  const parts=units.formatToParts(negative?-1:1);
  const integers=new Intl.NumberFormat('en-US',{maximumFractionDigits:0}).format(absolute/scale);
  return parts.map(part=>part.type==='integer'?integers:part.type==='fraction'?(absolute%scale).toString().padStart(digits,'0'):part.type==='group'?'':part.value).join('');
}

/** Validate SDK integer counters independently of exact money amounts. */
export function counter(value:unknown):number{const number=typeof value==='number'?value:typeof value==='string'&&/^\d+$/.test(value)?Number(value):NaN;if(!Number.isSafeInteger(number)||number<1)throw new LocalError('INVALID_COUNTER');return number;}

// Older journals stored minor units as decimal strings.
export function restoreAmount(key:string,value:unknown):unknown{
  if(key!=='amount'||typeof value!=='string')return value;
  if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value)))throw new LocalError('INVALID_AMOUNT');
  return Number(value);
}
