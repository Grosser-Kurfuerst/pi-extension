import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStatement,
  computeRuleDiscountCents,
  formatMoney,
  formatStatementTable,
  summarizeAccount,
  type LedgerEntry,
} from "./ledger.ts";

test("discount rule applies at exact minSubtotalCents boundary", () => {
  const discount = computeRuleDiscountCents(10_000, {
    code: "SAVE10",
    percentOff: 10,
    maxDiscountCents: 2_000,
    minSubtotalCents: 10_000,
  });
  assert.equal(discount, 1_000);
});

test("summarizeAccount caps discount against post-refund base", () => {
  const entries: LedgerEntry[] = [
    { id: "e1", accountId: "acc-1", kind: "charge", currency: "USD", amountCents: 10_000 },
    { id: "e2", accountId: "acc-1", kind: "refund", currency: "USD", amountCents: 7_000 },
    { id: "e3", accountId: "acc-1", kind: "discount", currency: "USD", amountCents: 5_000 },
  ];
  const summary = summarizeAccount("acc-1", "USD", entries);
  assert.equal(summary.discountCents, 3_000);
  assert.equal(summary.netTotalCents, 0);
});

test("formatMoney zero-pads single-digit cents", () => {
  assert.equal(formatMoney(1_005, "USD"), "$10.05");
  assert.equal(formatMoney(5, "CNY"), "¥0.05");
  assert.equal(formatMoney(-209, "EUR"), "-€2.09");
});

test("buildStatement and formatStatementTable end-to-end", () => {
  const entries: LedgerEntry[] = [
    { id: "a1", accountId: "beta", kind: "charge", currency: "USD", amountCents: 10_000 },
    { id: "a2", accountId: "alpha", kind: "charge", currency: "USD", amountCents: 20_005 },
  ];
  const summaries = buildStatement(entries, {
    sortBy: "netTotalDesc",
    discountRule: {
      code: "VIP",
      percentOff: 10,
      maxDiscountCents: 1_500,
      minSubtotalCents: 10_000,
    },
  });
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0]!.accountId, "alpha");
  assert.equal(summaries[0]!.netTotalCents, 18_505);
  assert.equal(summaries[1]!.accountId, "beta");
  assert.equal(summaries[1]!.netTotalCents, 9_000);

  const table = formatStatementTable(summaries);
  assert.match(table, /alpha \| USD \| \$185\.05 \| 1/);
  assert.match(table, /beta \| USD \| \$90\.00 \| 1/);
});
