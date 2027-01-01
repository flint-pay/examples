import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Flint } from '@flintpay/sdk';
import { preflight } from '../../src/flint.ts';

test('merchant preflight preserves sandbox response header guards without requiring payment readiness', async () => {
  const run = (headers: Record<string, string>, guard?: string) => preflight(new Flint({
    apiKey: 'flint_test_unit',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.headers.get('authorization'), 'Bearer flint_test_unit');
      assert.equal(request.headers.has('idempotency-key'), false);
      return Response.json({ data: {} }, { headers });
    },
  }), guard);
  assert.deepEqual(await run({ 'flint-mode': 'test', 'flint-sandbox-id': 'test_UNIT' }, 'test_UNIT'), { sandboxId: 'test_UNIT' });
  await assert.rejects(run({ 'flint-mode': 'live', 'flint-sandbox-id': 'test_UNIT' }), /Live API responses are refused/);
  await assert.rejects(run({ 'flint-mode': 'test' }), /Sandbox identity guard failed/);
  await assert.rejects(run({ 'flint-sandbox-id': 'test_OTHER' }, 'test_UNIT'), /Sandbox identity guard failed/);
});
