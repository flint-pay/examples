import {LocalError} from '../flint/errors.ts';
import type {Money} from '@flintpay/sdk';
export function moneyEqual(a:Money,b:Money):boolean{return a.currency===b.currency&&Number.isSafeInteger(a.amount)&&a.amount===b.amount;}

export function counter(value:unknown):number{const number=typeof value==='number'?value:typeof value==='string'&&/^\d+$/.test(value)?Number(value):NaN;if(!Number.isSafeInteger(number)||number<1)throw new LocalError('INVALID_COUNTER');return number;}

// Older journals stored minor units as decimal strings.
export function restoreAmount(key:string,value:unknown):unknown{
  if(key!=='amount'||typeof value!=='string')return value;
  const amount=Number(value);
  if(!/^\d+$/.test(value)||!Number.isSafeInteger(amount))throw new LocalError('INVALID_AMOUNT');
  return amount;
}
