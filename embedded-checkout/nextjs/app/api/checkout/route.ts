import { route } from "../../../lib/flint.ts";

// Opens a checkout for one item. Who buys and what they buy come from the server, never the page.
export const POST = route((flint) =>
  flint.checkoutSessions.handler({
    pageOrigins: (process.env.APP_ORIGIN || "http://localhost:4600").split(",").map((origin) => origin.trim()),
    async resolve() {
      return { items: [{ variantId: process.env.FLINT_VARIANT_ID!, quantity: 1 }] };
    },
  }),
);
export const OPTIONS = POST;
