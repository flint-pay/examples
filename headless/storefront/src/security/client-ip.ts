import {isIP} from 'node:net';

/**
 * The request header a trusted proxy sets to the buyer's address, from TRUSTED_CLIENT_IP_HEADER, for example
 * `cf-connecting-ip` behind Cloudflare. Off by default: a header is safe only when the proxy overwrites it on every
 * request and the app can't be reached without going through that proxy, or callers could pick their own address.
 */
export function trustedClientIpHeader(value:string|undefined):string|undefined{
  const name=value?.trim().toLowerCase();
  if(!name)return undefined;
  if(!/^[a-z0-9-]{1,64}$/.test(name)||['x-forwarded-for','forwarded'].includes(name))throw new Error('TRUSTED_CLIENT_IP_HEADER: name one header that your proxy sets to a single address, such as cf-connecting-ip');
  return name;
}

/** The address in a trusted header, or undefined when it holds anything but one IP address. */
export function trustedClientIp(value:string|null|undefined):string|undefined{
  const address=value?.trim();
  return address&&isIP(address)?address:undefined;
}
