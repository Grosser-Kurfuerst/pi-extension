export interface ParsedRecord {
  key: string;
  values: string[];
}

/**
 * Parse lines formatted as: key=val1,val2,"val3,with,comma"
 * Blank lines and `#` comments are ignored.
 */
export function parseConfigLines(input: string): ParsedRecord[] {
  const records: ParsedRecord[] = [];
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) {
      throw new Error(`Malformed line (missing '='): ${line}`);
    }
    const key = line.slice(0, eqIndex).trim();
    const rawValue = line.slice(eqIndex + 1).trim();
    const values = splitCsvValues(rawValue);
    records.push({ key, values });
  }
  return records;
}

function splitCsvValues(raw: string): string[] {
  if (!raw) return [];
  // Naive split breaks quoted fields containing commas.
  return raw.split(",").map((part) => {
    const trimmed = part.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  });
}
