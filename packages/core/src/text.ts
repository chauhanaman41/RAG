import { stripControlChars } from "./schemas";

/**
 * Cleans extracted document text before chunking while preserving code blocks,
 * SQL/Python symbols, and Markdown tables:
 * 1. Unicode NFKC normalization + strip null bytes & C0/C1 control chars.
 * 2. Rejoins soft-hyphenated line breaks (e.g. "col- lected" -> "collected").
 * 3. Collapses excess horizontal spaces/tabs per line without dropping lines.
 */
export function cleanExtractedText(raw: string): string {
  const nfkc = stripControlChars(raw.normalize("NFKC")).replace(/\u0000/g, "");
  const dehyphenated = nfkc
    .replace(/\r\n/g, "\n")
    .replace(/\b([a-zA-Z]{2,})-\s+([a-zA-Z]{2,})\b/g, "$1$2");

  const keptLines = dehyphenated
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trimEnd());

  return keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Splits plain text / DOCX / MD / pasted notes into numbered virtual sections
 * (~targetChars each, respecting paragraph boundaries) so non-PDF uploads support
 * granular citations (`section N`) without giant single-blob payloads.
 */
export function splitTextIntoVirtualSections(
  rawText: string,
  targetChars = 2500
): Record<string, string> {
  const text = rawText.trim();
  if (!text) return {};

  const cap = Math.max(400, targetChars);
  const rawParagraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  // Break any oversized single paragraph on newline or whitespace near cap
  const units: string[] = [];
  for (const para of rawParagraphs) {
    if (para.length <= cap) {
      units.push(para);
      continue;
    }
    const lines = para.split("\n").map((l) => l.trimEnd()).filter(Boolean);
    if (lines.length > 1 && lines.every((l) => l.length <= cap)) {
      let buf = "";
      for (const line of lines) {
        if (buf && buf.length + 1 + line.length > cap) {
          units.push(buf);
          buf = line;
        } else {
          buf = buf ? `${buf}\n${line}` : line;
        }
      }
      if (buf) units.push(buf);
      continue;
    }
    let pos = 0;
    while (pos < para.length) {
      let end = Math.min(para.length, pos + cap);
      if (end < para.length) {
        const minCut = pos + Math.floor(cap * 0.5);
        const spaceAt = para.lastIndexOf(" ", end);
        if (spaceAt >= minCut) end = spaceAt;
      }
      const slice = para.slice(pos, end).trim();
      if (slice) units.push(slice);
      pos = end;
      while (pos < para.length && para[pos] === " ") pos++;
    }
  }

  const sections: Record<string, string> = {};
  let secIdx = 1;
  let current = "";
  for (const unit of units) {
    if (current && current.length + 2 + unit.length > cap) {
      sections[String(secIdx++)] = current;
      current = unit;
    } else {
      current = current ? `${current}\n\n${unit}` : unit;
    }
  }
  if (current) {
    sections[String(secIdx)] = current;
  }
  return sections;
}

export function stripFileExtension(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) return "Untitled";
  const withoutExt = trimmed.replace(/(?!^)\.[^/.\\]+$/, "");
  return withoutExt || trimmed;
}

export function normalizeText(text: string): string {
  return cleanExtractedText(text);
}

export function capEmbeddingText(text: string, maxChars = 2000, maxTokens = 512): string {
  let out = text.trim();
  if (out.length > maxChars) {
    out = out.slice(0, maxChars).trimEnd();
  }
  while (estimateTokens(out) > maxTokens && out.length > 64) {
    out = out.slice(0, Math.floor(out.length * 0.85)).trimEnd();
  }
  return out;
}

/**
 * Converts Markdown pipe table text into linearized natural-language rows
 * for high-accuracy dense & cross-encoder scoring while keeping pipe tables for display.
 */
export function linearizeTableText(tableText: string): string {
  const lines = tableText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.includes("|"));
  if (lines.length < 2) return tableText;

  const parseRow = (line: string) =>
    line
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());

  const headers = parseRow(lines[0]!);
  const dataLines = lines.slice(1).filter((l) => !/^\|?[\s:-]+(?:\|[\s:-]+)*\|?$/.test(l));
  if (headers.length === 0 || dataLines.length === 0) return tableText;

  return dataLines
    .map((line, rIdx) => {
      const cells = parseRow(line);
      const pairs = headers
        .map((h, cIdx) => `${h || `Col ${cIdx + 1}`} = ${cells[cIdx] ?? ""}`)
        .filter((p) => !p.endsWith("= "));
      return `Row ${rIdx + 1}: ${pairs.join(", ")}.`;
    })
    .join("\n");
}

export function normalizeQuery(q: string): string {
  return stripControlChars(q).toLowerCase().replace(/\s+/g, " ").trim();
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const words = trimmed.split(/\s+/).length;
  const byChars = Math.ceil(trimmed.length / 4);
  const byWords = Math.ceil(words * 1.3);
  return Math.max(1, Math.round((byChars + byWords) / 2));
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "can", "will", "would", "could", "should",
  "into", "about", "there", "their", "they", "them", "these", "those", "which",
  "what", "when", "where", "who", "how", "why", "all", "any", "each", "more",
  "most", "other", "some", "such", "only", "than", "then", "also", "very",
  "just", "been", "being", "does", "did", "doing", "because", "between", "through",
  "under", "over", "after", "before", "while", "during", "using", "used", "use"
]);

export function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[._-]+|[._-]+$/g, ""))
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

/**
 * Tier 0 deterministic entity extractor (0 LLM calls):
 * Extracts capitalized multi-word names, acronyms, codes/IDs, dates, currencies, and metrics.
 */
export function extractDeterministicEntities(text: string, maxEntities = 12): string[] {
  const found = new Map<string, number>();
  const add = (val: string) => {
    const clean = val.trim();
    if (clean.length < 2 || clean.length > 80) return;
    if (STOP_WORDS.has(clean.toLowerCase())) return;
    found.set(clean, (found.get(clean) ?? 0) + 1);
  };

  // Multi-word capitalized entities (e.g., "Cloudflare Workers AI", "Section 4.2")
  const properNames = text.match(/\b[A-Z][a-zA-Z0-9-]*(?:\s+(?:[A-Z][a-zA-Z0-9-]*|of|and|for|the)){1,4}\b/g) ?? [];
  for (const m of properNames) add(m);

  // Acronyms & alphanumeric codes (e.g., "QDRANT", "ISO-27001", "ERR_403", "API", "v3.5")
  const codes = text.match(/\b(?:[A-Z]{2,}[A-Z0-9_-]*|[A-Z]{1,4}-\d{2,}[A-Z0-9-]*)\b/g) ?? [];
  for (const m of codes) add(m);

  // Dates & numbers with units
  const datesOrMetrics = text.match(/\b(?:\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}|\$?\d+(?:[.,]\d+)?(?:\s?(?:%|USD|MB|GB|KB|ms|s|K|M)))\b/g) ?? [];
  for (const m of datesOrMetrics) add(m);

  return [...found.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxEntities)
    .map(([k]) => k);
}

/**
 * Document-wide TF-IDF keyword extractor returning topK keywords per chunk.
 */
export function computeTfIdfKeywords(chunkTexts: string[], topK = 8): string[][] {
  const nDocs = chunkTexts.length;
  if (nDocs === 0) return [];
  const docFreq = new Map<string, number>();
  const chunkTokens = chunkTexts.map((t) => {
    const words = tokenizeWords(t);
    const unique = new Set(words);
    for (const w of unique) {
      docFreq.set(w, (docFreq.get(w) ?? 0) + 1);
    }
    return words;
  });

  return chunkTokens.map((words) => {
    if (words.length === 0) return [];
    const tf = new Map<string, number>();
    for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1);

    const scored: Array<[string, number]> = [];
    for (const [term, count] of tf.entries()) {
      const df = docFreq.get(term) ?? 1;
      const idf = Math.log((nDocs + 1) / (df + 0.5)) + 1;
      scored.push([term, (count / words.length) * idf]);
    }
    return scored
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, topK)
      .map(([term]) => term);
  });
}

/**
 * Extracts normalized numeric representations from text for grounded viz validation.
 */
export function extractNumbers(text: string): number[] {
  const nums: number[] = [];
  const matches = text.matchAll(/[-+]?\d[\d,]*(?:\.\d+)?\s*(%|k|m|b|million|billion|thousand)?/gi);
  for (const m of matches) {
    const raw = (m[0] ?? "").replace(/,/g, "").trim();
    if (!raw) continue;
    const suffix = (m[1] ?? "").toLowerCase();
    const base = parseFloat(raw);
    if (!Number.isFinite(base)) continue;
    nums.push(base);
    if (suffix === "k" || suffix === "thousand") nums.push(base * 1_000);
    if (suffix === "m" || suffix === "million") nums.push(base * 1_000_000);
    if (suffix === "b" || suffix === "billion") nums.push(base * 1_000_000_000);
    if (suffix === "%") nums.push(base / 100);
  }
  return nums;
}

/**
 * Finds the best matching character span in text for a user query.
 */
export function findBestSpan(text: string, query: string): { start: number; end: number } {
  if (!text) return { start: 0, end: 0 };
  const lower = text.toLowerCase();
  const terms = tokenizeWords(query);
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) {
      const start = Math.max(0, idx - 30);
      const end = Math.min(text.length, idx + term.length + 90);
      return { start, end };
    }
  }
  return { start: 0, end: Math.min(text.length, 160) };
}
