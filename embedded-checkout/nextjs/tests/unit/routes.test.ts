import assert from "node:assert/strict";
import { before, test } from "node:test";

const APP_ORIGIN = "http://localhost:4600";
const calls: { path: string; body: Record<string, unknown> }[] = [];

before(() => {
  process.env.FLINT_API_KEY = "flint_test_PLACEHOLDER";
  process.env.FLINT_VARIANT_ID = "var_example";
  process.env.FLINT_WEBHOOK_ENDPOINT_ID = "whep_example";
  process.env.APP_ORIGIN = `${APP_ORIGIN}, https://preview.example`;
  // A stand-in for Flint's API: the order, the embedded session, and its mount token.
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path: url.pathname, body });
    const data =
      url.pathname === "/v1/orders"
        ? { order_id: "ord_example" }
        : url.pathname === "/v1/checkout-sessions"
          ? { checkout_session_id: "cs_example", mount_secret: "ckms_v1.example" }
          : {
              checkout_session: { checkout_session_id: "cs_example", status: "open", completion_outcome: null, order_id: "ord_example" },
              mount_token: "ckmt_v1.example",
              mount_token_expires_at: "2026-12-12T18:02:00Z",
              mount_url: "https://checkout.withflintpay.com/checkout/mount/ckmp_v1.example",
            };
    return Response.json({ data }, { status: 201 });
  };
});

function open(origin: string): Request {
  return new Request(`${APP_ORIGIN}/api/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ contract: 1, action: "open", checkout_id: "h3ZkQ9vX2mLp8RtY4sWn6A", page_url: `${origin}/` }),
  });
}

test("opens an embedded checkout for the configured variant", async () => {
  const { POST } = await import("../../app/api/checkout/route.ts");
  const response = await POST(open(APP_ORIGIN));
  assert.equal(response.status, 200);
  const answer = (await response.json()) as { status: string; mount_secret: string; mount: { token: string } };
  assert.equal(answer.status, "open");
  assert.equal(answer.mount_secret, "ckms_v1.example");
  assert.equal(answer.mount.token, "ckmt_v1.example");
  const order = calls.find((call) => call.path === "/v1/orders");
  assert.deepEqual(order?.body["line_items"], [{ type: "variant", variant_id: "var_example", quantity: 1 }]);
  const session = calls.find((call) => call.path === "/v1/checkout-sessions");
  assert.equal(session?.body["surface"], "embedded");
  assert.equal(session?.body["page_origin"], APP_ORIGIN);
});

test("accepts each origin in a comma-separated APP_ORIGIN", async () => {
  const { POST } = await import("../../app/api/checkout/route.ts");
  const response = await POST(open("https://preview.example"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://preview.example");
});

test("refuses to run with a key that isn't a sandbox key", async () => {
  const { POST } = await import("../../app/api/checkout/route.ts");
  process.env.FLINT_API_KEY = "flint_live_PLACEHOLDER";
  try {
    await assert.rejects(() => POST(open(APP_ORIGIN)), /sandbox key/);
  } finally {
    process.env.FLINT_API_KEY = "flint_test_PLACEHOLDER";
  }
});

test("refuses a page on another origin", async () => {
  const { POST } = await import("../../app/api/checkout/route.ts");
  const response = await POST(open("https://attacker.example"));
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "origin_not_allowed");
});

test("answers the browser's preflight", async () => {
  const { OPTIONS } = await import("../../app/api/checkout/route.ts");
  const response = await OPTIONS(new Request(`${APP_ORIGIN}/api/checkout`, { method: "OPTIONS", headers: { Origin: APP_ORIGIN } }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), APP_ORIGIN);
});

test("refuses an unsigned webhook", async () => {
  const { POST } = await import("../../app/api/webhooks/flint/route.ts");
  const response = await POST(new Request(`${APP_ORIGIN}/api/webhooks/flint`, { method: "POST", body: "{}" }));
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "signature_missing");
});
