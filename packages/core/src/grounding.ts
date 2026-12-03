import {
  AnswerMetaSchema,
  StructuredAnswerSchema,
  VizSpecSchema,
  type AnswerMeta,
  type RetrievedSource,
  type StructuredAnswer,
  type VizSpec
} from "./schemas";
import { extractNumbers } from "./text";

export function parseStructuredAnswerJson(rawText: string): StructuredAnswer | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidates.unshift(fenceMatch[1].trim());
  }
  const objMatch = trimmed.match(/\{[\s\S]*\}/);
  if (objMatch && objMatch[0]) {
    candidates.push(objMatch[0].trim());
  }

  for (const candidate of candidates) {
    const parsed = tryParseJson(candidate);
    if (!parsed || typeof parsed !== "object") continue;
    const res = StructuredAnswerSchema.safeParse(parsed);
    if (res.success) return res.data;
  }
  return null;
}

export interface ParsedAnswer {
  markdown: string;
  viz: VizSpec | null;
  meta: AnswerMeta;
  citedIndices: number[];
}

function tryParseJson(raw: string): unknown | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function extractCitedIndices(markdown: string): number[] {
  const nums = new Set<number>();
  for (const m of markdown.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) nums.add(n);
  }
  return [...nums].sort((a, b) => a - b);
}

/**
 * Strips fenced `viz` / `json` blocks and any unclosed streaming tail so raw JSON never flashes in UI.
 */
export function stripStreamingFences(rawText: string): {
  prose: string;
  sketchingViz: boolean;
} {
  let text = rawText.replace(/```(?:viz|json)\s*[\s\S]*?```/gi, "");
  let sketchingViz = false;

  const openFence = text.match(/```(?:viz|json)\b[\s\S]*$/i);
  if (openFence && openFence.index !== undefined) {
    sketchingViz = /^```viz\b/i.test(openFence[0]);
    text = text.slice(0, openFence.index);
  } else {
    const trailingJson = text.match(/\{\s*"(?:answerable|type)"\s*:[\s\S]*$/);
    if (trailingJson && trailingJson.index !== undefined) {
      sketchingViz = /"type"\s*:/.test(trailingJson[0]);
      text = text.slice(0, trailingJson.index);
    }
  }

  // Strip stray trailing backtick remnants
  text = text.replace(/`{1,3}\s*$/, "").trim();
  return { prose: text, sketchingViz };
}

/**
 * Resilient parser for LLM outputs containing Markdown + optional ```viz JSON + trailing ```json meta.
 */
export function parseAnswerOutput(rawText: string): ParsedAnswer {
  let working = rawText.trim();
  let viz: VizSpec | null = null;
  let meta: AnswerMeta = { answerable: "yes", confidence: 0.7, follow_ups: [] };

  // Extract fenced blocks (viz and json/meta)
  const fenceRegex = /```(viz|json)?\s*([\s\S]*?)```/gi;
  const removals: Array<{ start: number; end: number }> = [];

  for (const match of working.matchAll(fenceRegex)) {
    const lang = (match[1] ?? "").toLowerCase();
    const body = (match[2] ?? "").trim();
    const parsed = tryParseJson(body);
    if (!parsed || typeof parsed !== "object") {
      if (lang === "viz" || lang === "json") {
        removals.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
      }
      continue;
    }

    if (lang === "viz" || "type" in (parsed as Record<string, unknown>)) {
      const vRes = VizSpecSchema.safeParse(parsed);
      if (vRes.success && !viz) {
        viz = vRes.data;
        removals.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
        continue;
      }
      if (lang === "viz") {
        removals.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
        continue;
      }
    }

    if ("answerable" in (parsed as Record<string, unknown>)) {
      const mRes = AnswerMetaSchema.safeParse(parsed);
      if (mRes.success) {
        meta = mRes.data;
        removals.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
      }
    }
  }

  if (removals.length > 0) {
    let stripped = "";
    let cursor = 0;
    for (const r of removals.sort((a, b) => a.start - b.start)) {
      stripped += working.slice(cursor, r.start);
      cursor = r.end;
    }
    stripped += working.slice(cursor);
    working = stripped.trim();
  }

  // Strip any unclosed viz/json fences or unfenced trailing meta JSON
  const trailingMatch = working.match(/(\{\s*"answerable"\s*:[\s\S]*\})\s*$/);
  if (trailingMatch && trailingMatch[1]) {
    const parsed = tryParseJson(trailingMatch[1]);
    const mRes = AnswerMetaSchema.safeParse(parsed);
    if (mRes.success) {
      meta = mRes.data;
      working = working.slice(0, trailingMatch.index).trim();
    }
  }
  working = stripStreamingFences(working).prose;

  // Detect refusal language if meta didn't explicitly flag no-answer
  if (
    meta.answerable === "yes" &&
    /\b(?:not\s+found\s+in\s+the\s+provided\s+sources|cannot\s+answer\s+from\s+the\s+sources|no\s+information\s+in\s+the\s+sources)\b/i.test(
      working
    )
  ) {
    meta = { ...meta, answerable: "no", confidence: Math.min(meta.confidence, 0.25) };
  }

  return {
    markdown: working,
    viz,
    meta,
    citedIndices: extractCitedIndices(working)
  };
}

function isNumberGrounded(val: number, sourceNums: number[]): boolean {
  if (!Number.isFinite(val)) return false;
  return sourceNums.some((sn) => {
    if (sn === val) return true;
    const tol = Math.max(1e-6, Math.abs(sn) * 0.005);
    return Math.abs(sn - val) <= tol;
  });
}

function collectVizNumbers(viz: VizSpec): number[] {
  const nums: number[] = [];
  switch (viz.type) {
    case "bar":
    case "line":
      for (const item of viz.items) nums.push(item.value);
      break;
    case "table":
      for (const r of viz.rows) {
        for (const cell of r) {
          if (typeof cell === "number") nums.push(cell);
          else nums.push(...extractNumbers(cell));
        }
      }
      break;
    case "flow":
      break;
  }
  return nums;
}

/**
 * Validates that every numeric figure inside bar/line/table visuals appears in cited page text,
 * and that flow node labels are short, non-empty, and edge endpoints exist.
 */
export function validateVizGrounding(
  viz: VizSpec,
  sources: RetrievedSource[]
): { grounded: boolean; totalNumbers: number; ungroundedNumbers: number[]; reason?: string } {
  const parsed = VizSpecSchema.safeParse(viz);
  if (!parsed.success) {
    return {
      grounded: false,
      totalNumbers: 0,
      ungroundedNumbers: [],
      reason: "malformed_viz_spec"
    };
  }

  if (parsed.data.type === "flow") {
    const nodeIds = new Set<string>();
    for (const node of parsed.data.nodes) {
      const label = node.label.trim();
      if (!label || label.length > 60) {
        return {
          grounded: false,
          totalNumbers: 0,
          ungroundedNumbers: [],
          reason: "invalid_flow_node_label"
        };
      }
      nodeIds.add(node.id);
    }
    for (const edge of parsed.data.edges) {
      if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
        return {
          grounded: false,
          totalNumbers: 0,
          ungroundedNumbers: [],
          reason: "invalid_flow_edge_reference"
        };
      }
    }
    return { grounded: true, totalNumbers: 0, ungroundedNumbers: [] };
  }

  const sourceNumbers = sources.flatMap((s) => extractNumbers(`${s.doc_title} ${s.text}`));
  const vizNums = collectVizNumbers(parsed.data);
  if (vizNums.length === 0) {
    return { grounded: true, totalNumbers: 0, ungroundedNumbers: [] };
  }

  const ungrounded = vizNums.filter((n) => !isNumberGrounded(n, sourceNumbers));
  return {
    grounded: ungrounded.length === 0,
    totalNumbers: vizNums.length,
    ungroundedNumbers: ungrounded,
    reason: ungrounded.length > 0 ? "ungrounded_numeric_values" : undefined
  };
}

export interface CitedSentence {
  sentence_index: number;
  sentence: string;
  citations: number[];
}

export function extractCitedSentences(markdown: string): CitedSentence[] {
  const sentences = markdown
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  return sentences
    .map((sentence, idx) => ({
      sentence_index: idx,
      sentence,
      citations: extractCitedIndices(sentence)
    }))
    .filter((s) => s.citations.length > 0);
}
