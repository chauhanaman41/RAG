import { stripControlChars } from "./schemas";

export function normalizeText(text: string): string {
  return stripControlChars(text)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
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
