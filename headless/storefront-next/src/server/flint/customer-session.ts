import {FlintError,type Flint} from '@flintpay/sdk';
import type {Auth,ReadOptions} from './auth.ts';
import type {Store} from '../store/db.ts';
import {IdentityStore,randomReference} from '../identity/index.ts';
import type {User} from '../identity/index.ts';
import {LocalError} from './errors.ts';

const TTL_SECONDS=3600;

/**
 * A customer session for a signed-in buyer, for the buyer's own `/v1/me` reads such as their loyalty balance.
 * The secret lives in the identity database's vault, which the account example shares in combined mode. This app
 * never refreshes it: a secret near its expiry is replaced by a new session, so the two apps can't race on one
 * refresh token.
 */
export class CustomerTokens {
  client:Flint;auth:Auth;identity:IdentityStore;store:Store;sandboxId:string;
  constructor(client:Flint,auth:Auth,identity:IdentityStore,store:Store,sandboxId:string){this.client=client;this.auth=auth;this.identity=identity;this.store=store;this.sandboxId=sandboxId;}
  private async secret(user:User,replace?:string):Promise<string>{
    if(!this.identity.isBound(user,this.sandboxId))throw new LocalError('SESSION_ENDED',401);
    return this.store.locked(`customer-session:${user.user_id}`,async()=>{
      const vault=this.identity.vault(user.user_id,this.sandboxId);
      if(vault&&vault.secret!==replace&&vault.expires_at>Date.now()+60_000)return vault.secret;
      const session=await this.client.customerSessions.create({customer_id:user.flint_customer_id!,expires_in_seconds:TTL_SECONDS},this.auth.merchant(randomReference('custsess_')));
      if(session.customer_id!==user.flint_customer_id||!session.secret||!session.refresh_token||!session.refresh_token_expires_at)throw new LocalError('SESSION_ENDED',401);
      this.identity.saveVault({user_id:user.user_id,sandbox_id:this.sandboxId,customer_session_id:session.customer_session_id,secret:session.secret,refresh_token:session.refresh_token,expires_at:Date.parse(session.expires_at),refresh_expires_at:Date.parse(session.refresh_token_expires_at)});
      return session.secret;
    });
  }
  /** Runs a read as the buyer. A secret Flint no longer accepts is replaced once. */
  async read<T>(user:User,call:(options:ReadOptions)=>Promise<T>):Promise<T>{
    const secret=await this.secret(user);
    try{return await call(this.auth.customer(secret));}
    catch(error){
      if(!(error instanceof FlintError)||error.status!==401)throw error;
      return call(this.auth.customer(await this.secret(user,secret)));
    }
  }
}
