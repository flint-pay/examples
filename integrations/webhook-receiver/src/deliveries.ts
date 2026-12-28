import { randomUUID } from 'node:crypto';
import { FlintError } from '@flintpay/sdk';
import type { Flint, CreateWebhookTestEventRequest, WebhookDelivery, WebhookDeliveryAction, WebhookDeliveryAttempt, WebhookEventRecord } from '@flintpay/sdk';
import type { Inbox } from './inbox.ts';

/**
 * Events with a delivery that Flint gave up on, and those deliveries. A delivery fails after its last automatic
 * attempt, about three days after the event. With an endpoint ID, only that endpoint's deliveries are returned.
 */
export async function failedDeliveries(client: Flint, options: { endpointId?: string; since: Date; limit: number }) {
  const found: Array<{ event: WebhookEventRecord; delivery: WebhookDelivery }> = [];
  const events = client.webhookEvents.list({
    page_size: 100,
    delivery_status: ['failed'],
    created_after: options.since.toISOString(),
    ...(options.endpointId ? { webhook_endpoint_id: options.endpointId } : {}),
  });
  for await (const event of events) {
    const deliveries = await client.webhookDeliveries.list({ webhook_event_id: event.webhook_event_id, page_size: 100 });
    for (const delivery of deliveries.data) {
      if (delivery.status !== 'failed') continue;
      if (options.endpointId && delivery.webhook_endpoint_id !== options.endpointId) continue;
      found.push({ event, delivery });
    }
    if (found.length >= options.limit) break;
  }
  return found.slice(0, options.limit);
}

/** Every attempt Flint made for one delivery, oldest first, with the status code and diagnosis for each. */
export async function deliveryAttempts(client: Flint, webhookDeliveryId: string): Promise<WebhookDeliveryAttempt[]> {
  const attempts: WebhookDeliveryAttempt[] = [];
  for await (const attempt of client.webhookDeliveries.listAttempts(webhookDeliveryId, { page_size: 100 })) attempts.push(attempt);
  return attempts.sort((a, b) => a.attempt_number - b.attempt_number);
}

/**
 * Asks Flint to send the event again to the endpoint's current URL. The idempotency key is saved before the
 * request. If the answer is lost, running the same command again replays the saved key instead of sending a
 * second resend. Once Flint answers, the key is cleared so a later resend is a new request.
 *
 * The resent event keeps its webhook_event_id. If this app already recorded the event, the inbox treats the
 * resend as a duplicate; use `requeue` to process a recorded event again.
 */
export async function resendDelivery(client: Flint, inbox: Inbox, webhookDeliveryId: string, reason?: string): Promise<WebhookDeliveryAction> {
  const key = inbox.resendKey(webhookDeliveryId, () => `examples-webhook-resend-${randomUUID()}`);
  try {
    const action = await client.webhookDeliveries.resend(webhookDeliveryId, reason ? { reason_message: reason } : {}, { idempotencyKey: key, maxRetries: 0 });
    inbox.finishResend(webhookDeliveryId);
    return action;
  } catch (error) {
    // Keep the key when the outcome is unknown, so the retry can't resend twice.
    if (error instanceof FlintError && error.outcome !== 'unknown') inbox.finishResend(webhookDeliveryId);
    throw error;
  }
}

/** Asks Flint to send a small fixture event to the endpoint now. Test events are delivered once and never retried. */
export async function sendTestEvent(client: Flint, endpointId: string, eventType: string) {
  const result = await client.webhookEndpoints.createTestEvent(
    endpointId,
    { event_type: eventType as CreateWebhookTestEventRequest['event_type'] },
    { idempotencyKey: `examples-webhook-test-${randomUUID()}`, maxRetries: 0 },
  );
  // A registered endpoint answers with the delivery. Only a flint listen endpoint answers with a stream event.
  if (!('attempt_status' in result)) {
    throw new Error(`Flint published ${result.webhook_event_id} to the flint listen stream, not to a registered endpoint's delivery.`);
  }
  return result;
}
