import type {CheckoutRecord} from '../store/db.ts';

export type ReadOptions={token:string};
type WriteOptions=ReadOptions&{idempotencyKey:string;maxRetries:number};

function options(token:string,key?:string){
  return key===undefined?{token}:{token,idempotencyKey:key,maxRetries:0};
}

export function createAuth(apiKey:string){
  function merchant():ReadOptions;
  function merchant(key:string):WriteOptions;
  function merchant(key?:string){return options(apiKey,key);}
  function customer(secret:string):ReadOptions;
  function customer(secret:string,key:string):WriteOptions;
  function customer(secret:string,key?:string){return options(secret,key);}
  function checkout(record:CheckoutRecord):ReadOptions;
  function checkout(record:CheckoutRecord,key:string):WriteOptions;
  function checkout(record:CheckoutRecord,key?:string){
    if(!record.checkout_session_id||!record.checkout_auth_token)throw new Error('checkout_credentials_missing');
    return options(record.checkout_auth_token,key);
  }
  return {merchant,customer,checkout};
}
export type Auth=ReturnType<typeof createAuth>;
