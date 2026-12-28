import { FlintError, type WebhookEventRecord } from '@flintpay/sdk';
import { runtime } from '@/server/runtime.ts';

// On a version mismatch the SDK has verified the signature, event ID and type.
// Deliveries queued under version 1 carry the resource ID directly in data.
function queuedV1(event: unknown): event is Pick<WebhookEventRecord, 'webhook_event_id' | 'event_type' | 'mode' | 'data'> & { payload_version: 1 } {
  return event instanceof Object && 'payload_version' in event && event.payload_version === 1;
}

// Optional. The checkout never waits for webhooks; a verified order.paid adds a line to the confirmation,
// and checkout_session.invalidated marks the session for replacement on the next read.
export async function POST(request: Request) {
  const { client, auth, config, store } = await runtime();
  if (!config.webhookSecret) return new Response(null, { status: 404 });
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > 65536) return Response.json({ error: 'too_large' }, { status: 413 });
  let event;
  try {
    event = await client.with(auth.merchant()).webhooks.verify(raw, request.headers, { secret: config.webhookSecret });
  } catch (error) {
    if (!(error instanceof FlintError)) throw error;
    if (error.code === 'webhook_invalid') return Response.json({ error: 'invalid_signature' }, { status: 400 });
    if (error.code !== 'webhook_version_mismatch' || !queuedV1(error.error)) return new Response(null, { status: 500 });
    event = error.error;
  }
  if (event.mode !== 'test') return Response.json({ error: 'invalid_mode' }, { status: 400 });
  const { webhook_event_id: eventId, event_type: type, data } = event;
  const resource = (event.payload_version === 1 ? data : data?.object) as Record<string, unknown> | undefined;
  const objectId = resource?.[`${type.split('.')[0]}_id`];
  store.transaction(() => {
    const inserted = store.run('INSERT OR IGNORE INTO webhook_events VALUES(?,?,?,?)', eventId, type, typeof objectId === 'string' ? objectId : null, Date.now());
    if (inserted.changes !== 1) return;
    if (type === 'order.paid' && typeof objectId === 'string') store.run('INSERT OR IGNORE INTO order_signals VALUES(?,?)', objectId, Date.now());
    if (type === 'checkout_session.invalidated' && typeof objectId === 'string') store.run('UPDATE checkouts SET needs_replacement=1 WHERE checkout_session_id=?', objectId);
  });
  return Response.json({ received: true });
}
