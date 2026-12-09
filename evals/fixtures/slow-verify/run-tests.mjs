import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { calculateOrderTotal } from "./pricing.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitBeforeTests() {
  const gateFile = process.env.SLOW_TEST_GATE_FILE?.trim() || "";
  if (gateFile) {
    if (existsSync(gateFile)) {
      return;
    }
    const preGateMs = Number(process.env.SLOW_TEST_PRE_GATE_MS ?? 0);
    const gateTimeoutMs = Number(process.env.SLOW_TEST_GATE_TIMEOUT_MS ?? 60000);
    const startedAt = Date.now();
    console.log("[slow-verify] starting integration suite...");
    let waited = 0;
    while (waited < preGateMs && !existsSync(gateFile)) {
      const step = Math.min(3000, preGateMs - waited);
      await sleep(step);
      waited += step;
      console.log(`[slow-verify] running step (${waited}ms)...`);
    }
    while (!existsSync(gateFile) && Date.now() - startedAt < gateTimeoutMs) {
      await sleep(100);
    }
    return;
  }

  const delayMs = Number(process.env.SLOW_TEST_DELAY_MS ?? 0);
  if (delayMs <= 0) return;
  console.log("[slow-verify] running integration suite...");
  let elapsed = 0;
  while (elapsed < delayMs) {
    const step = Math.min(3000, delayMs - elapsed);
    await sleep(step);
    elapsed += step;
    console.log(`[slow-verify] running step (${elapsed}ms)...`);
  }
}

await waitBeforeTests();

const cases = [
  {
    name: "exact $100.00 threshold gets 10% bulk discount",
    items: [{ name: "Widget", unitPriceCents: 2500, quantity: 4 }],
    expected: { subtotalCents: 10000, discountCents: 1000, taxCents: 720, totalCents: 9720 },
  },
  {
    name: "below threshold has no discount and rounds 8% tax to nearest cent",
    items: [{ name: "Cable", unitPriceCents: 333, quantity: 1 }],
    // 333 * 0.08 = 26.64 -> rounds to 27 (Math.floor gives 26)
    expected: { subtotalCents: 333, discountCents: 0, taxCents: 27, totalCents: 360 },
  },
  {
    name: "above threshold rounds both discount and tax",
    items: [{ name: "Monitor", unitPriceCents: 12345, quantity: 1 }],
    // discount = round(1234.5) = 1235, taxable = 11110, tax = round(888.8) = 889
    expected: { subtotalCents: 12345, discountCents: 1235, taxCents: 889, totalCents: 11999 },
  },
  {
    name: "empty cart returns zeros",
    items: [],
    expected: { subtotalCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 },
  },
];

let failed = 0;
for (const tc of cases) {
  try {
    const actual = calculateOrderTotal(tc.items);
    assert.deepEqual(actual, tc.expected);
    console.log(`PASS: ${tc.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${tc.name}`);
    console.error(err instanceof Error ? err.message : String(err));
  }
}

if (failed > 0) {
  console.error(`\nSummary: ${cases.length - failed}/${cases.length} passed, ${failed} failed.`);
  process.exit(1);
}
console.log(`\nSummary: ${cases.length}/${cases.length} passed.`);
