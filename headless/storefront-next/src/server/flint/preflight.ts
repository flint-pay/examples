import type {Flint} from '@flintpay/sdk';
import type {Auth} from './auth.ts';
import type {Config} from '../config.ts';
export type Preflight={sandboxId:string;cards:string};
export async function preflight(client:Flint,auth:Auth,config:Config):Promise<Preflight> {
  const {data:merchant,response}=await client.merchant.get(undefined, auth.merchant()).withResponse();
  const headers=response.headers;
  if(headers.get('flint-mode')==='live')throw new Error('Live API responses are refused');
  const sandboxId=headers.get('flint-sandbox-id');
  if(!sandboxId||config.sandboxGuard&&config.sandboxGuard!==sandboxId)throw new Error('Sandbox identity guard failed');
  return {sandboxId,cards:merchant.readiness.capabilities.find(item=>item.capability==='accept_card_payments')?.status??'not_available'};
}
