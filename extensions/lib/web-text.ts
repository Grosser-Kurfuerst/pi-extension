import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

export const MAX_SEARCH_RAW_BYTES = 1024 * 1024;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

const HTML_TAG_REGEX =
  /(?:<\/[a-zA-Z][a-zA-Z0-9:-]*\s*>|<[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[a-zA-Z_:@][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>)/g;

export function stripHtmlAndNoise(text: string): string {
  if (!text) return "";
  const withoutBlocks = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<!DOCTYPE\b[^>]*>/gi, " ");
  const withoutTags = withoutBlocks.replace(HTML_TAG_REGEX, " ");
  const decoded = decodeHtmlEntities(withoutTags).replace(/\r\n?/g, "\n");
  return decoded
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const FALLBACK_NOISE_SELECTOR = "script, style, noscript, nav, header, footer, aside, template, svg, iframe";

function resolveSafeHttpUrl(rawHref: string, baseUrl?: string): string | null {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

interface TableLikeElement {
  nodeName: string;
  children?: ArrayLike<TableLikeElement>;
  innerHTML?: string;
  textContent?: string | null;
}

function collectDirectTableRows(tableNode: TableLikeElement): TableLikeElement[] {
  const rows: TableLikeElement[] = [];
  const children = Array.from(tableNode.children ?? []);
  for (const child of children) {
    const tag = child.nodeName.toUpperCase();
    if (tag === "TR") {
      rows.push(child);
    } else if (tag === "THEAD" || tag === "TBODY" || tag === "TFOOT") {
      for (const grandChild of Array.from(child.children ?? [])) {
        if (grandChild.nodeName.toUpperCase() === "TR") {
          rows.push(grandChild);
        }
      }
    }
  }
  return rows;
}

function formatMarkdownUrl(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function createTurndownService(baseUrl?: string): TurndownService {
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    strongDelimiter: "**",
  });

  turndown.remove([
    "script",
    "style",
    "noscript",
    "template",
    "iframe",
    "nav",
    "aside",
  ]);
  turndown.remove((node) => node.nodeName.toLowerCase() === "svg");

  // Preserve intraword snake_case identifiers (e.g. web_fetch, PI_WEB_SEARCH_PROVIDER) without noisy "\_" escaping.
  const defaultEscape = turndown.escape.bind(turndown);
  turndown.escape = (str: string) =>
    defaultEscape(str).replace(/(?<=[A-Za-z0-9])\\_(?=[A-Za-z0-9])/g, "_");

  // Only emit http:/https: links (resolving relative hrefs against baseUrl) and drop javascript:/data: URIs.
  turndown.addRule("safeHttpLinks", {
    filter(node) {
      return node.nodeName === "A" && Boolean(node.getAttribute("href"));
    },
    replacement(content, node) {
      const label = content.replace(/\s+/g, " ").trim();
      const rawHref = node.getAttribute("href") ?? "";
      const safeUrl = resolveSafeHttpUrl(rawHref, baseUrl);
      if (!safeUrl) {
        return label;
      }
      if (!label) {
        return safeUrl;
      }
      return `[${label}](${formatMarkdownUrl(safeUrl)})`;
    },
  });

  // Drop inline data:/javascript: image URIs (e.g. large base64 images) while keeping alt text or http(s) URLs.
  turndown.addRule("safeHttpImages", {
    filter: "img",
    replacement(_content, node) {
      const alt = (node.getAttribute("alt") ?? "").replace(/\s+/g, " ").trim();
      const rawSrc = node.getAttribute("src") ?? "";
      const safeUrl = resolveSafeHttpUrl(rawSrc, baseUrl);
      if (!safeUrl) {
        return alt;
      }
      return `![${alt.replace(/([[\]])/g, "\\$1")}](${formatMarkdownUrl(safeUrl)})`;
    },
  });

  // Record bottom-up rendered Markdown for each <th>/<td> so gfmTables reads cells in O(1)
  // without re-parsing nested <table> innerHTML (avoids O(2^D) CPU DoS on nested tables).
  const cellMarkdownByNode = new WeakMap<object, string>();
  turndown.addRule("captureTableCells", {
    filter: ["th", "td"],
    replacement(content, node) {
      cellMarkdownByNode.set(node as unknown as object, content);
      return content;
    },
  });

  // Convert HTML tables to clean GFM pipe tables in linear time.
  turndown.addRule("gfmTables", {
    filter: "table",
    replacement(_content, node) {
      const rows = collectDirectTableRows(node as unknown as TableLikeElement);
      if (rows.length === 0) return "";

      const matrix: string[][] = [];
      let maxCols = 0;

      for (const row of rows) {
        const cells: string[] = [];
        for (const child of Array.from(row.children ?? [])) {
          const tag = child.nodeName.toUpperCase();
          if (tag !== "TH" && tag !== "TD") continue;
          const rawCellMd = cellMarkdownByNode.get(child as unknown as object) ?? "";
          const cellMd = rawCellMd
            .replace(/\r\n?/g, "\n")
            .replace(/\n+/g, " ")
            .replace(/\|/g, "\\|")
            .trim();
          cells.push(cellMd);
        }
        if (cells.length > 0) {
          maxCols = Math.max(maxCols, cells.length);
          matrix.push(cells);
        }
      }

      if (matrix.length === 0 || maxCols === 0) return "";

      const normalizeRow = (cells: string[]): string => {
        const padded = cells.slice();
        while (padded.length < maxCols) padded.push("");
        return `| ${padded.join(" | ")} |`;
      };

      const headerRow = normalizeRow(matrix[0]!);
      const separatorRow = `| ${new Array<string>(maxCols).fill("---").join(" | ")} |`;
      const bodyRows = matrix.slice(1).map(normalizeRow);
      return `\n\n${[headerRow, separatorRow, ...bodyRows].join("\n")}\n\n`;
    },
  });

  return turndown;
}

function normalizeMarkdownWhitespace(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseNormalizedHtmlDocument(html: string): Document {
  let { document } = parseHTML(html);
  const rootTag = document.documentElement?.tagName?.toUpperCase();

  if (rootTag !== "HTML") {
    const wrapped =
      rootTag === "BODY" || rootTag === "HEAD"
        ? `<!doctype html><html>${html}</html>`
        : `<!doctype html><html><body>${html}</body></html>`;
    ({ document } = parseHTML(wrapped));
  }

  const docEl = document.documentElement;
  if (!docEl) {
    return document as unknown as Document;
  }

  // Ensure direct-child <head> is documentElement.firstElementChild so linkedom's .head & .title see it.
  let head =
    Array.from(docEl.children ?? []).find((el) => el.tagName?.toUpperCase() === "HEAD") ?? null;
  if (!head) {
    head = document.createElement("head");
    docEl.prepend(head);
  } else if (docEl.firstElementChild !== head) {
    docEl.prepend(head);
  }

  // Locate direct-child <body> only (ignoring nested <body> inside <svg><foreignObject> etc., and avoiding
  // linkedom's .body getter which fabricates an empty <body> whenever elements sit between </head> and <body>).
  let body =
    Array.from(docEl.children ?? []).find((el) => el.tagName?.toUpperCase() === "BODY") ?? null;
  if (body) {
    if (head.nextElementSibling !== body) {
      head.after(body);
    }
  } else {
    body = document.createElement("body");
    for (const node of Array.from(docEl.childNodes)) {
      if (node !== head) {
        body.appendChild(node);
      }
    }
    head.after(body);
  }

  return document as unknown as Document;
}

export function htmlToMarkdown(html: string, baseUrl?: string): string {
  if (!html || html.trim().length === 0) return "";

  const turndown = createTurndownService(baseUrl);
  let extractedTitle = "";
  let markdown = "";

  try {
    const document = parseNormalizedHtmlDocument(html);
    const parsed = new Readability(document, { keepClasses: true }).parse();
    if (parsed && typeof parsed.content === "string") {
      const candidateText = typeof parsed.textContent === "string" ? parsed.textContent.trim() : "";
      if (candidateText.length > 0 && parsed.content.trim().length > 0) {
        const candidateMd = normalizeMarkdownWhitespace(turndown.turndown(parsed.content));
        if (candidateMd.length > 0) {
          markdown = candidateMd;
          extractedTitle = typeof parsed.title === "string" ? parsed.title.replace(/\s+/g, " ").trim() : "";
        }
      }
    }
  } catch {
    // Fall through to clean DOM body fallback below.
  }

  if (markdown.length === 0) {
    // Re-parse untouched HTML because Readability mutates the DOM in place before returning null/empty.
    try {
      const fallbackDoc = parseNormalizedHtmlDocument(html);
      const titleEl = fallbackDoc.head?.querySelector?.("title");
      extractedTitle = (titleEl?.textContent ?? "").replace(/\s+/g, " ").trim();

      const root = fallbackDoc.body;
      if (root) {
        for (const noise of Array.from(root.querySelectorAll?.(FALLBACK_NOISE_SELECTOR) ?? [])) {
          noise.remove();
        }
        markdown = normalizeMarkdownWhitespace(turndown.turndown(root.innerHTML ?? ""));
      }
    } catch {
      return stripHtmlAndNoise(html);
    }
  }

  if (markdown.length === 0) {
    return "";
  }

  if (extractedTitle.length > 0) {
    const firstLine = markdown.split("\n", 1)[0] ?? "";
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(firstLine);
    const firstHeadingText = headingMatch ? headingMatch[1]!.trim() : "";
    if (firstHeadingText.toLowerCase() !== extractedTitle.toLowerCase()) {
      markdown = `# ${extractedTitle}\n\n${markdown}`;
    }
  }

  return normalizeMarkdownWhitespace(markdown);
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  let used = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

export function truncateChars(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  if (maxChars <= 3) return chars.slice(0, Math.max(0, maxChars)).join("");
  return `${chars.slice(0, maxChars - 3).join("")}...`;
}

export function redactSecret(text: string, secret: string): string {
  if (!secret || secret.length === 0) return text;
  return text.split(secret).join("[REDACTED]");
}

export function capTextToUtf8Bytes(text: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes >= maxBytes) {
    return truncateUtf8Bytes(text, maxBytes);
  }
  const budget = maxBytes - suffixBytes;
  return `${truncateUtf8Bytes(text, budget).trimEnd()}${suffix}`;
}

export async function readResponseTextWithCap(
  response: Response,
  maxRawBytes: number,
  label: string,
): Promise<string> {
  const rawContentLength = response.headers.get("content-length");
  if (rawContentLength !== null) {
    const parsedLength = Number.parseInt(rawContentLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxRawBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors.
      }
      throw new Error(`${label} response exceeded maximum raw size (${maxRawBytes} bytes).`);
    }
  }

  if (!response.body) {
    const fallbackText = await response.text();
    if (Buffer.byteLength(fallbackText, "utf8") > maxRawBytes) {
      throw new Error(`${label} response exceeded maximum raw size (${maxRawBytes} bytes).`);
    }
    return fallbackText;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxRawBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors.
          }
          throw new Error(`${label} response exceeded maximum raw size (${maxRawBytes} bytes).`);
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}
