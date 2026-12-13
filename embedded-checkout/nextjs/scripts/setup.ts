// Creates the product the Buy button sells, in your sandbox. Without --apply it only prints the plan.
//   npm run setup             # dry run
//   npm run setup -- --apply  # creates the product and prints FLINT_VARIANT_ID

const apply = process.argv.includes("--apply");
const apiKey = process.env.FLINT_API_KEY ?? "";
const baseUrl = (process.env.FLINT_API_BASE_URL || "https://api.withflintpay.com").replace(/\/+$/, "");

export const product = {
  variant_mode: "simple",
  name: "Field notebook",
  product_type: "digital",
  default_variant: { sku: "EMBED-NOTEBOOK", unit_price_money: { amount: 1200, currency: "USD" } },
};

async function main(): Promise<void> {
  if (!apiKey.startsWith("flint_test_")) {
    console.error("Set FLINT_API_KEY to a sandbox test key (flint_test_...) in .env. This example never uses a live key.");
    process.exitCode = 1;
    return;
  }
  console.log(`Creates a digital product "${product.name}" at $12.00 in the sandbox for this key.`);
  if (!apply) {
    console.log("Dry run. Run npm run setup -- --apply to create it.");
    return;
  }
  const response = await fetch(`${baseUrl}/v1/products`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "embedded-checkout-example-notebook-v1",
    },
    body: JSON.stringify(product),
  });
  const body = (await response.json().catch(() => ({}))) as { data?: { default_variant_id?: string }; error?: { message?: string } };
  if (!response.ok || !body.data?.default_variant_id) {
    console.error(`Flint answered ${response.status}: ${body.error?.message ?? "no variant ID"}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Add this line to .env:\nFLINT_VARIANT_ID=${body.data.default_variant_id}`);
}

if (import.meta.main) await main();
