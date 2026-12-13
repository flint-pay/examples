import { createFlint, type Flint } from "@flintpay/js/server";

type Handler = (request: Request) => Promise<Response>;

// Builds the route's handler on its first request, so `next build` runs without your secrets.
export function route(make: (flint: Flint) => Handler): Handler {
  let handler: Handler | undefined;
  return async (request) => {
    if (!process.env.FLINT_API_KEY?.startsWith("flint_test_")) throw new Error("Set FLINT_API_KEY to a sandbox key (flint_test_...).");
    return (handler ??= make(createFlint({ apiKey: process.env.FLINT_API_KEY, baseUrl: process.env.FLINT_API_BASE_URL || undefined })))(request);
  };
}
