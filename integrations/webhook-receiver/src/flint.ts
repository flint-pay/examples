import { Flint, FlintError } from '@flintpay/sdk';
import type { RequestOptions } from '@flintpay/sdk';

export function createClient(baseUrl: string, sandboxGuard?: string): Flint {
  return new Flint({
    baseUrl,
    timeoutMs: 20_000,
    apiKey: null,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (response.headers.get('Flint-Mode') === 'live') throw new Error('Live API responses are refused');
      const sandbox = response.headers.get('Flint-Sandbox-Id');
      if (sandboxGuard && sandbox && sandbox !== sandboxGuard) throw new Error('Sandbox identity guard failed');
      return response;
    },
  });
}

type ReadOptions = Omit<RequestOptions, 'idempotencyKey'> & { idempotencyKey?: never };

/** The only place credential options are built. Reads take no key; every write must pass one. */
export function createAuth(apiKey: string) {
  function merchant(): ReadOptions;
  function merchant(idempotencyKey: string): RequestOptions;
  function merchant(idempotencyKey?: string): RequestOptions {
    return idempotencyKey ? { token: apiKey, idempotencyKey, maxRetries: 0 } : { token: apiKey };
  }
  return { merchant };
}
export type Auth = ReturnType<typeof createAuth>;

/** Confirms the key reaches a test sandbox, and the one in FLINT_SANDBOX_ID when it is set. */
export async function preflight(client: Flint, auth: Auth, sandboxGuard?: string): Promise<{ sandboxId: string }> {
  const { response } = await client.merchant.get(undefined, auth.merchant()).withResponse();
  const headers = response.headers;
  if (headers.get('flint-mode') === 'live') throw new Error('Live API responses are refused');
  const sandboxId = headers.get('flint-sandbox-id');
  if (!sandboxId || (sandboxGuard && sandboxGuard !== sandboxId)) throw new Error('Sandbox identity guard failed');
  return { sandboxId };
}

/** A short description of a failed Flint call that is safe to store and print: no bodies, no credentials. */
export function describeError(error: unknown): string {
  if (error instanceof FlintError) {
    const status = error.status ? ` ${error.status}` : '';
    const request = error.requestId ? ` (request ${error.requestId})` : '';
    return `${error.code ?? error.name}${status}${request}`;
  }
  return error instanceof Error ? error.message : 'unknown error';
}
