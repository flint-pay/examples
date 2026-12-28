import { FlintError } from '@flintpay/sdk';
import type { Flint } from '@flintpay/sdk';
import { routing, log } from './events.ts';
import type { Inbox } from './inbox.ts';

export const MAX_BODY_BYTES = 1024 * 1024;

export type Received = { status: number; body: Record<string, unknown>; recorded?: boolean };

/**
 * Verify, deduplicate, record, acknowledge. Nothing slow happens here: Flint waits at most 10 seconds for a 2xx,
 * so the work itself runs later from the inbox. A 2xx is returned only after the event is committed, so a crash
 * before that point makes Flint deliver it again.
 */
export async function receive(rawBody: Uint8Array, headers: Headers, deps: { client: Flint; inbox: Inbox; secrets: readonly string[] }): Promise<Received> {
  if (rawBody.byteLength > MAX_BODY_BYTES) return { status: 413, body: { error: 'too_large' } };

  let event;
  try {
    // Verify the bytes exactly as they arrived. Parsing and re-serializing the JSON first breaks the signature.
    event = await deps.client.webhooks.verify(rawBody, headers, { secret: [...deps.secrets] });
  } catch (error) {
    if (!(error instanceof FlintError)) throw error;
    // Record only the reason. The body, the headers, and the secret stay out of logs.
    log({ event: 'webhook_rejected', name: error.name, code: error.code });
    if (error.code !== 'webhook_invalid') return { status: 500, body: { error: error.code } };
    return { status: 400, body: { error: 'invalid_signature' } };
  }

  // This example runs against a sandbox only. A live event means the endpoint is registered in the wrong mode.
  if (event.mode !== 'test') {
    log({ event: 'webhook_rejected', code: 'live_event_refused', webhook_event_id: event.webhook_event_id });
    return { status: 400, body: { error: 'live_event_refused' } };
  }

  const route = routing(event);
  const recorded = deps.inbox.record({
    webhookEventId: event.webhook_event_id,
    eventType: event.event_type,
    source: 'delivery',
    test: event.test,
    payload: JSON.stringify(event),
    createdAt: event.created_at,
    process: route.process,
    ignoredReason: route.process ? undefined : route.reason,
  });
  log({
    event: recorded ? 'webhook_recorded' : 'webhook_duplicate',
    webhook_event_id: event.webhook_event_id,
    event_type: event.event_type,
    ...(route.process ? {} : { ignored: route.reason }),
  });
  // Duplicates and event types without a handler still get a 2xx. Anything else makes Flint retry for days.
  return { status: 200, body: { received: true, duplicate: !recorded }, recorded };
}
