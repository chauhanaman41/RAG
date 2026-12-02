import { getConfig } from "./config";
import type { BBox, ChunkInput, TemplateId } from "./schemas";
import { detectTemplate, TEMPLATES } from "./templates";
import {
  capEmbeddingText,
  cleanExtractedText,
  computeTfIdfKeywords,
  estimateTokens,
  extractDeterministicEntities,
  linearizeTableText,
  normalizeText
} from "./text";

export interface ParsedBlock {
  type: "heading" | "paragraph" | "table" | "qa" | "message" | "list";
  text: string;
  heading_path: string[];
  page?: number | null;
  bbox?: BBox | null;
  level?: number;
}

export interface ChunkDocumentInput {
  docId: string;
  docTitle: string;
  docHash: string;
  workspaceId?: string;
  template?: TemplateId | "auto";
  fileName?: string;
  text?: string;
  blocks?: ParsedBlock[];
}

function splitIntoSentences(text: string): string[] {
  const parts = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"(\[])/);
  return parts.length > 1 ? parts : text.split(/\n+/);
}

function tailOverlapText(text: string, overlapTokens: number): string {
  if (overlapTokens <= 0) return "";
  const words = text.trim().split(/\s+/);
  if (words.length <= 2) return "";
  // ~0.75 words per token approximation
  const wordCount = Math.min(words.length, Math.max(8, Math.round(overlapTokens * 0.78)));
  const tail = words.slice(-wordCount).join(" ");
  return tail.length > 0 ? tail : "";
}

function splitTextToMaxTokens(text: string, maxTokens: number, overlapTokens: number, tableHeader?: string): string[] {
  if (estimateTokens(text) <= maxTokens) return [text];

  const lines = tableHeader ? text.split("\n") : splitIntoSentences(text);
  const out: string[] = [];
  let current = tableHeader ? `${tableHeader}\n` : "";

  for (const unit of lines) {
    const trimmed = unit.trim();
    if (!trimmed) continue;
    if (tableHeader && trimmed === tableHeader.trim()) continue;

    const candidate = current ? `${current}\n${trimmed}` : trimmed;
    if (estimateTokens(candidate) <= maxTokens) {
      current = candidate;
      continue;
    }

    if (current.trim() && current.trim() !== tableHeader?.trim()) {
      out.push(current.trim());
      const overlap = tableHeader ? tableHeader : tailOverlapText(current, overlapTokens);
      current = overlap ? `${overlap}\n${trimmed}` : trimmed;
    } else {
      // Single giant sentence/line: slice by words
      const words = trimmed.split(/\s+/);
      const stepWords = Math.max(20, Math.floor(maxTokens * 0.7));
      const ovWords = Math.min(Math.floor(stepWords / 3), Math.round(overlapTokens * 0.75));
      for (let i = 0; i < words.length; i += Math.max(1, stepWords - ovWords)) {
        const slice = words.slice(i, i + stepWords).join(" ");
        if (slice) out.push(slice);
        if (i + stepWords >= words.length) break;
      }
      current = "";
    }
  }

  if (current.trim() && current.trim() !== tableHeader?.trim()) {
    out.push(current.trim());
  }
  return out;
}

export function parseTextToBlocks(rawText: string, template: TemplateId): ParsedBlock[] {
  const clean = normalizeText(rawText);
  if (!clean) return [];

  const headingStack: string[] = [];
  const blocks: ParsedBlock[] = [];

  if (template === "table") {
    const lines = clean.split("\n");
    if (lines.length > 0) {
      blocks.push({
        type: "table",
        text: clean,
        heading_path: []
      });
      return blocks;
    }
  }

  const rawParagraphs = clean.split(/\n{2,}/);
  for (const para of rawParagraphs) {
    const p = para.trim();
    if (!p) continue;

    // Markdown heading
    const mdHeading = p.match(/^(#{1,6})\s+(.+)$/);
    if (mdHeading && mdHeading[1] && mdHeading[2]) {
      const level = mdHeading[1].length;
      const title = mdHeading[2].trim();
      headingStack.splice(level - 1);
      headingStack[level - 1] = title;
      blocks.push({
        type: "heading",
        text: title,
        level,
        heading_path: headingStack.filter(Boolean)
      });
      continue;
    }

    // Contract / Paper numbered section heading (single short line)
    const numberedHeading =
      (template === "contract" || template === "paper") &&
      !p.includes("\n") &&
      p.length <= 110 &&
      /^(?:(?:\d+\.)+\d*\s+[A-Z]|Section\s+\d+|Article\s+[IVX0-9]+|Abstract|Introduction|Methodology|Conclusion|References)\b/i.test(p);
    if (numberedHeading) {
      headingStack[0] = p;
      headingStack.splice(1);
      blocks.push({
        type: "heading",
        text: p,
        level: 1,
        heading_path: [...headingStack]
      });
      continue;
    }

    const type: ParsedBlock["type"] =
      template === "qa" && /^(?:Q\d*[:.]|Question[:.])/i.test(p)
        ? "qa"
        : template === "thread" && /^(?:From:|On .+ wrote:)/m.test(p)
          ? "message"
          : /^[-*]\s+/m.test(p)
            ? "list"
            : "paragraph";

    blocks.push({
      type,
      text: p,
      heading_path: [...headingStack]
    });
  }

  return blocks;
}

export function chunkDocument(input: ChunkDocumentInput): {
  template: TemplateId;
  chunks: ChunkInput[];
} {
  const cfg = getConfig().limits.chunking;
  const rawJoined = cleanExtractedText(
    input.text ?? (input.blocks ?? []).map((b) => b.text).join("\n\n")
  );
  const template: TemplateId =
    !input.template || input.template === "auto"
      ? detectTemplate(rawJoined, input.fileName)
      : input.template;

  const tpl = TEMPLATES[template];
  const targetTokens = Math.min(tpl.targetTokens, cfg.target_tokens);
  const maxTokens = Math.min(tpl.maxTokens, cfg.max_tokens);
  const minTokens = Math.min(tpl.minTokens, cfg.min_tokens);
  const overlapTokens = Math.min(tpl.overlapTokens, cfg.overlap_tokens);

  const blocks =
    input.blocks && input.blocks.length > 0
      ? input.blocks
      : parseTextToBlocks(rawJoined, template);

  interface DraftChunk {
    text: string;
    heading_path: string[];
    page: number | null;
    bbox: BBox | null;
  }

  const drafts: DraftChunk[] = [];
  let accText = "";
  let accHeading: string[] = [];
  let accPage: number | null = null;
  let accBbox: BBox | null = null;

  const flush = (carryOverlap: boolean) => {
    const trimmed = accText.trim();
    if (!trimmed) return;
    drafts.push({
      text: trimmed,
      heading_path: accHeading,
      page: accPage,
      bbox: accBbox
    });
    accText = carryOverlap ? tailOverlapText(trimmed, overlapTokens) : "";
    accPage = null;
    accBbox = null;
  };

  for (const block of blocks) {
    const bText = normalizeText(block.text);
    if (!bText) continue;

    if (block.type === "heading") {
      if (accText.trim() && estimateTokens(accText) >= minTokens) {
        flush(false);
      }
      accHeading = block.heading_path;
      accText = accText ? `${accText}\n${bText}` : bText;
      accPage = accPage ?? block.page ?? null;
      accBbox = accBbox ?? block.bbox ?? null;
      continue;
    }

    const tableHeader =
      block.type === "table" ? bText.split("\n")[0] : undefined;

    if (estimateTokens(bText) > maxTokens) {
      if (accText.trim()) flush(false);
      const pieces = splitTextToMaxTokens(bText, maxTokens, overlapTokens, tableHeader);
      for (const piece of pieces) {
        drafts.push({
          text: piece,
          heading_path: block.heading_path.length ? block.heading_path : accHeading,
          page: block.page ?? null,
          bbox: block.bbox ?? null
        });
      }
      accHeading = block.heading_path;
      continue;
    }

    const combined = accText ? `${accText}\n\n${bText}` : bText;
    if (estimateTokens(combined) > targetTokens && estimateTokens(accText) >= minTokens) {
      flush(template !== "table" && template !== "qa");
      const nextCombined = accText ? `${accText}\n\n${bText}` : bText;
      if (estimateTokens(nextCombined) <= maxTokens) {
        accText = nextCombined;
      } else {
        accText = bText;
      }
      accHeading = block.heading_path;
      accPage = block.page ?? null;
      accBbox = block.bbox ?? null;
    } else if (estimateTokens(combined) > maxTokens) {
      flush(false);
      accText = bText;
      accHeading = block.heading_path;
      accPage = block.page ?? null;
      accBbox = block.bbox ?? null;
    } else {
      accText = combined;
      if (block.heading_path.length > 0) accHeading = block.heading_path;
      accPage = accPage ?? block.page ?? null;
      accBbox = accBbox ?? block.bbox ?? null;
    }
  }
  flush(false);

  // Merge trailing tiny chunk with previous if within maxTokens
  if (drafts.length > 1) {
    const last = drafts[drafts.length - 1]!;
    const prev = drafts[drafts.length - 2]!;
    if (
      estimateTokens(last.text) < minTokens &&
      estimateTokens(`${prev.text}\n\n${last.text}`) <= maxTokens
    ) {
      prev.text = `${prev.text}\n\n${last.text}`;
      drafts.pop();
    }
  }

  // Fallback for empty input
  if (drafts.length === 0 && rawJoined.trim()) {
    drafts.push({
      text: normalizeText(rawJoined).slice(0, 2000),
      heading_path: [],
      page: null,
      bbox: null
    });
  }

  const tfIdfKeywords = computeTfIdfKeywords(
    drafts.map((d) => d.text),
    cfg.top_keywords
  );

  let cursor = 0;
  const chunks: ChunkInput[] = drafts.map((d, idx) => {
    const chunkId = `${input.docId}::c${idx}`;
    const prevId = idx > 0 ? `${input.docId}::c${idx - 1}` : null;
    const nextId = idx < drafts.length - 1 ? `${input.docId}::c${idx + 1}` : null;
    const headingLine = d.heading_path.length ? ` > ${d.heading_path.join(" / ")}` : "";
    const header = `[${input.docTitle}${headingLine}]`;
    const bodyForEmbedding =
      template === "table" ? linearizeTableText(d.text) : d.text;
    const contextual = capEmbeddingText(`${header}\n${bodyForEmbedding}`, 2000, 512);
    const tokenCount = Math.min(maxTokens, Math.max(1, estimateTokens(d.text)));
    const charStart = cursor;
    const charEnd = charStart + d.text.length;
    cursor = charEnd + 2;

    return {
      chunk_id: chunkId,
      doc_id: input.docId,
      doc_title: input.docTitle,
      doc_hash: input.docHash,
      workspace_id: input.workspaceId ?? "default",
      template,
      chunk_index: idx,
      text: d.text,
      contextual_text: contextual,
      token_count: tokenCount,
      heading_path: d.heading_path,
      page: d.page,
      bbox: d.bbox,
      prev_id: prevId,
      next_id: nextId,
      keywords: tfIdfKeywords[idx] ?? [],
      entities: extractDeterministicEntities(d.text, cfg.max_entities),
      char_start: charStart,
      char_end: charEnd
    };
  });

  return { template, chunks };
}
