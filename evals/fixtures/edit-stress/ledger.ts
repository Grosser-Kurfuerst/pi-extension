export type Currency = "USD" | "EUR" | "CNY";

export type EntryKind = "charge" | "refund" | "discount" | "tax";

export interface LedgerEntry {
  id: string;
  accountId: string;
  kind: EntryKind;
  currency: Currency;
  amountCents: number;
  tags?: string[];
  note?: string;
}

export interface DiscountRule {
  code: string;
  percentOff: number;
  maxDiscountCents: number;
  minSubtotalCents: number;
}

export interface AccountSummary {
  accountId: string;
  currency: Currency;
  grossChargeCents: number;
  refundCents: number;
  discountCents: number;
  taxCents: number;
  netTotalCents: number;
  entryCount: number;
}

export interface StatementOptions {
  includeZeroAccounts?: boolean;
  sortBy?: "accountId" | "netTotalDesc";
  discountRule?: DiscountRule;
  taxRateBps?: number;
}

const CURRENCY_SYMBOLS: Record<Currency, string> = {
  USD: "$",
  EUR: "€",
  CNY: "¥",
};

export function validateEntry(entry: LedgerEntry): string[] {
  const errors: string[] = [];
  if (!entry.id.trim()) {
    errors.push("id must be non-empty");
  }
  if (!entry.accountId.trim()) {
    errors.push("accountId must be non-empty");
  }
  if (!Number.isInteger(entry.amountCents)) {
    errors.push("amountCents must be an integer");
  }
  if (entry.amountCents < 0) {
    errors.push("amountCents must be non-negative");
  }
  if (!(entry.currency in CURRENCY_SYMBOLS)) {
    errors.push(`unsupported currency: ${entry.currency}`);
  }
  return errors;
}

export function normalizeEntries(entries: readonly LedgerEntry[]): LedgerEntry[] {
  const seen = new Set<string>();
  const normalized: LedgerEntry[] = [];

  for (const raw of entries) {
    const errors = validateEntry(raw);
    if (errors.length > 0) {
      throw new Error(`Invalid entry ${raw.id || "<missing>"}: ${errors.join(", ")}`);
    }
    if (seen.has(raw.id)) {
      continue;
    }
    seen.add(raw.id);
    normalized.push({
      ...raw,
      id: raw.id.trim(),
      accountId: raw.accountId.trim(),
      tags: raw.tags ? raw.tags.map((t) => t.trim().toLowerCase()).filter(Boolean) : [],
      note: raw.note?.trim(),
    });
  }

  return normalized;
}

export function groupEntriesByAccount(
  entries: readonly LedgerEntry[],
): Map<string, LedgerEntry[]> {
  const groups = new Map<string, LedgerEntry[]>();
  for (const entry of entries) {
    const key = `${entry.accountId}::${entry.currency}`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }
  return groups;
}

export function computeRuleDiscountCents(
  subtotalCents: number,
  rule?: DiscountRule,
): number {
  if (!rule) {
    return 0;
  }
  if (subtotalCents <= rule.minSubtotalCents) {
    return 0;
  }
  const raw = Math.round((subtotalCents * rule.percentOff) / 100);
  return Math.min(raw, rule.maxDiscountCents);
}

export function computeTaxCents(taxableCents: number, taxRateBps = 0): number {
  if (taxableCents <= 0 || taxRateBps <= 0) {
    return 0;
  }
  return Math.round((taxableCents * taxRateBps) / 10_000);
}

export function summarizeAccount(
  accountId: string,
  currency: Currency,
  entries: readonly LedgerEntry[],
  options: StatementOptions = {},
): AccountSummary {
  let grossChargeCents = 0;
  let refundCents = 0;
  let discountCents = 0;
  let taxCents = 0;

  for (const entry of entries) {
    switch (entry.kind) {
      case "charge": {
        grossChargeCents += entry.amountCents;
        break;
      }
      case "refund": {
        refundCents += entry.amountCents;
        break;
      }
      case "discount": {
        discountCents += entry.amountCents;
        break;
      }
      case "tax": {
        taxCents += entry.amountCents;
        break;
      }
    }
  }

  const baseAfterRefunds = Math.max(0, grossChargeCents - refundCents);
  const ruleDiscount = computeRuleDiscountCents(baseAfterRefunds, options.discountRule);
  discountCents += ruleDiscount;

  const effectiveDiscount = Math.min(discountCents, grossChargeCents);
  const taxableBase = Math.max(0, baseAfterRefunds - effectiveDiscount);

  if (options.taxRateBps && options.taxRateBps > 0) {
    taxCents += computeTaxCents(taxableBase, options.taxRateBps);
  }

  const netTotalCents = taxableBase + taxCents;

  return {
    accountId,
    currency,
    grossChargeCents,
    refundCents,
    discountCents: effectiveDiscount,
    taxCents,
    netTotalCents,
    entryCount: entries.length,
  };
}

export function buildStatement(
  rawEntries: readonly LedgerEntry[],
  options: StatementOptions = {},
): AccountSummary[] {
  const normalized = normalizeEntries(rawEntries);
  const grouped = groupEntriesByAccount(normalized);
  const summaries: AccountSummary[] = [];

  for (const [, bucket] of grouped) {
    if (bucket.length === 0) continue;
    const first = bucket[0]!;
    const summary = summarizeAccount(first.accountId, first.currency, bucket, options);
    if (!options.includeZeroAccounts && summary.netTotalCents === 0) {
      continue;
    }
    summaries.push(summary);
  }

  if (options.sortBy === "netTotalDesc") {
    summaries.sort((a, b) => {
      if (b.netTotalCents !== a.netTotalCents) {
        return b.netTotalCents - a.netTotalCents;
      }
      return a.accountId.localeCompare(b.accountId);
    });
  } else {
    summaries.sort((a, b) => {
      const byAccount = a.accountId.localeCompare(b.accountId);
      if (byAccount !== 0) return byAccount;
      return a.currency.localeCompare(b.currency);
    });
  }

  return summaries;
}

export function formatMoney(amountCents: number, currency: Currency): string {
  const symbol = CURRENCY_SYMBOLS[currency];
  const negative = amountCents < 0;
  const abs = Math.abs(amountCents);
  const major = Math.floor(abs / 100);
  const minor = abs % 100;
  const formatted = `${symbol}${major}.${minor}`;
  return negative ? `-${formatted}` : formatted;
}

export function formatStatementTable(summaries: readonly AccountSummary[]): string {
  const lines: string[] = ["ACCOUNT | CURRENCY | NET | ENTRIES"];
  for (const s of summaries) {
    lines.push(
      `${s.accountId} | ${s.currency} | ${formatMoney(s.netTotalCents, s.currency)} | ${s.entryCount}`,
    );
  }
  return lines.join("\n");
}
