import { route } from "../../../../lib/flint.ts";

// Fulfill here, from the signed webhook, never from the page's event.
export const POST = route((flint) =>
  flint.webhooks.handler({
    endpointId: process.env.FLINT_WEBHOOK_ENDPOINT_ID!,
    async onOrderPaid(event) {
      console.log(`Order ${String(event.data.object.order_id)} is paid (${event.webhook_event_id}).`);
    },
  }),
);
