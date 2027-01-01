import {Flint} from '@flintpay/sdk';
export function createClient(baseUrl:string,transport:typeof fetch=fetch):Flint{
  return new Flint({baseUrl,apiKey:null,maxRetries:0,fetch: async(input,init)=>{
    const response=await transport(input,{...init,redirect:'error'});
    if(response.headers.get('Flint-Mode')==='live'){await response.body?.cancel();throw new Error('Live API responses are refused');}
    return response;
  }});
}
