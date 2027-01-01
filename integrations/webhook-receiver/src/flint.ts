import { Flint, FlintError } from '@flintpay/sdk';
import type { Config } from './config.ts';

export function createClient({ apiBaseUrl, apiKey, sandboxGuard }: Config): Flint {
  return new Flint({
    baseUrl: apiBaseUrl,
    timeoutMs: 20_000,
    apiKey,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (response.headers.get('Flint-Mode') === 'live') throw new Error('Live API responses are refused');
      const sandbox = response.headers.get('Flint-Sandbox-Id');
      if (sandboxGuard && sandbox && sandbox !== sandboxGuard) throw new Error('Sandbox identity guard failed');
      return response;
    },
  });
}

/** Confirms the key reaches a test sandbox, and the one in FLINT_SANDBOX_ID when it is set. */
export async function preflight(client: Flint, sandboxGuard?: string): Promise<{ sandboxId: string }> {
  const { response } = await client.merchant.get().withResponse();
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
    return `${error.code}${status}${request}`;
  }
  return error instanceof Error ? error.message : 'unknown error';
}
