import type { TemplateId } from "./schemas";

export interface TemplateDefinition {
  id: TemplateId;
  label: string;
  description: string;
  targetTokens: number;
  maxTokens: number;
  minTokens: number;
  overlapTokens: number;
}

export const TEMPLATES: Record<TemplateId, TemplateDefinition> = {
  general: {
    id: "general",
    label: "General",
    description: "Heading-aware prose & markdown sections with sentence/paragraph overlap.",
    targetTokens: 400,
    maxTokens: 600,
    minTokens: 80,
    overlapTokens: 60
  },
  paper: {
    id: "paper",
    label: "Paper",
    description: "Academic/research documents with Abstract, Methods, Results, and numbered sections.",
    targetTokens: 400,
    maxTokens: 600,
    minTokens: 80,
    overlapTokens: 60
  },
  contract: {
    id: "contract",
    label: "Contract / Manual",
    description: "Clause- and section-numbered policies, agreements, and technical manuals.",
    targetTokens: 400,
    maxTokens: 600,
    minTokens: 80,
    overlapTokens: 60
  },
  qa: {
    id: "qa",
    label: "Q&A",
    description: "Question-and-answer pairs kept intact whenever possible.",
    targetTokens: 400,
    maxTokens: 600,
    minTokens: 80,
    overlapTokens: 60
  },
  table: {
    id: "table",
    label: "Table",
    description: "CSV/TSV/Markdown tables preserving header rows on every chunk.",
    targetTokens: 400,
    maxTokens: 600,
    minTokens: 80,
    overlapTokens: 60
  },
  thread: {
    id: "thread",
    label: "Thread",
    description: "Email threads, chat logs, and multi-author discussions split by message turn.",
    targetTokens: 400,
    maxTokens: 600,
    minTokens: 80,
    overlapTokens: 60
  },
  plain: {
    id: "plain",
    label: "Plain",
    description: "Unstructured plain text with sliding token window and mid-paragraph overlap.",
    targetTokens: 400,
    maxTokens: 600,
    minTokens: 80,
    overlapTokens: 60
  }
};

export function detectTemplate(text: string, fileName?: string): TemplateId {
  const lowerName = (fileName ?? "").toLowerCase();
  if (lowerName.endsWith(".csv") || lowerName.endsWith(".tsv")) return "table";

  const lines = text.split(/\r?\n/).slice(0, 80);
  const sample = lines.join("\n");

  // CSV / Markdown pipe table detection
  const pipeLines = lines.filter((l) => (l.match(/\|/g) ?? []).length >= 2).length;
  const commaLines = lines.filter((l) => (l.match(/,/g) ?? []).length >= 3).length;
  if (pipeLines >= 3 || (commaLines >= 4 && lines.length >= 4 && !/[.!?]\s+[A-Z]/.test(sample))) {
    return "table";
  }

  // Thread / Email detection
  const threadHits = (sample.match(/^(?:From:|To:|Subject:|Date:|On .+ wrote:|>|\[\d{1,2}:\d{2})/gm) ?? []).length;
  if (threadHits >= 2) return "thread";

  // Q&A detection
  const qaHits = (sample.match(/^(?:Q\d*[:.]|Question[:.]|A\d*[:.]|Answer[:.]|FAQ\b)/gim) ?? []).length;
  if (qaHits >= 2) return "qa";

  // Academic paper detection
  if (/\b(?:abstract|methodology|introduction|references|et al\.|bibliography)\b/i.test(sample)) {
    return "paper";
  }

  // Contract / manual detection
  const clauseHits = (sample.match(/^(?:\d+(?:\.\d+)+\s+[A-Z]|Section\s+\d+|Article\s+[IVX0-9]+|Clause\s+\d+)/gm) ?? []).length;
  if (clauseHits >= 2 || /\b(?:hereinafter|whereas|indemnify|warranty|shall not)\b/i.test(sample)) {
    return "contract";
  }

  // Markdown / structured headings -> general, otherwise plain
  if (/^#{1,6}\s+\S/m.test(sample)) return "general";
  return text.includes("\n\n") ? "general" : "plain";
}
