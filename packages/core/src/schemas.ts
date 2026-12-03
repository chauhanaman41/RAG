import { z } from "zod";
import { getConfig } from "./config";

export const TemplateIdSchema = z.enum([
  "general",
  "paper",
  "contract",
  "qa",
  "table",
  "thread",
  "plain"
]);
export type TemplateId = z.infer<typeof TemplateIdSchema>;

export const BBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number()
});
export type BBox = z.infer<typeof BBoxSchema>;

export function stripControlChars(input: string): string {
  // Preserve \t, \n, \r; remove ASCII C0/C1 control chars
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

export const MAX_WORKSPACE_CHARS = 300_000;

export const UnifiedIngestSchema = z
  .object({
    title: z.string().trim().min(1).max(256).transform(stripControlChars),
    workspace_id: z.string().min(1).max(64).default("default"),
    text: z.string().max(600_000).transform(stripControlChars).optional(),
    page_count: z.number().int().positive().nullable().optional(),
    pages: z.record(z.string().regex(/^\d+$/), z.string().transform(stripControlChars)).optional(),
    source_type: z.enum(["pdf", "docx", "txt", "md", "paste"]).default("paste")
  })
  .refine(
    (d) =>
      Boolean(d.text?.trim()) ||
      Boolean(d.pages && Object.values(d.pages).some((p) => p.trim().length > 0)),
    { message: "Document must contain readable text or pages." }
  );
export type UnifiedIngestInput = z.infer<typeof UnifiedIngestSchema>;

export const QueryRequestSchema = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(getConfig().limits.payload_bounds.max_question_chars)
    .transform(stripControlChars),
  workspace: z.string().min(1).max(64).default("default"),
  pinned_doc_ids: z.array(z.string().max(128)).max(20).default([])
});
export type QueryRequest = z.infer<typeof QueryRequestSchema>;

export const VizSpecSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("table"),
    title: z.string().trim().min(1).max(120),
    headers: z.array(z.string().trim().min(1).max(50)).min(2).max(6),
    rows: z.array(z.array(z.union([z.string().max(80), z.number()]))).min(1).max(12)
  }),
  z.object({
    type: z.literal("bar"),
    title: z.string().trim().min(1).max(120),
    unit: z.string().max(24).optional(),
    items: z
      .array(z.object({ label: z.string().trim().min(1).max(60), value: z.number() }))
      .min(2)
      .max(10)
  }),
  z.object({
    type: z.literal("line"),
    title: z.string().trim().min(1).max(120),
    unit: z.string().max(24).optional(),
    items: z
      .array(z.object({ label: z.string().trim().min(1).max(60), value: z.number() }))
      .min(2)
      .max(10)
  }),
  z.object({
    type: z.literal("flow"),
    title: z.string().trim().min(1).max(120),
    nodes: z
      .array(z.object({ id: z.string().trim().min(1), label: z.string().trim().min(1).max(60) }))
      .min(2)
      .max(10),
    edges: z
      .array(
        z.object({
          from: z.string().trim().min(1),
          to: z.string().trim().min(1),
          label: z.string().max(60).optional()
        })
      )
      .max(15)
  })
]);
export type VizSpec = z.infer<typeof VizSpecSchema>;

export const AnswerMetaSchema = z.object({
  answerable: z.enum(["yes", "partial", "no"]),
  confidence: z.number().min(0).max(1).default(0.5),
  follow_ups: z.array(z.string().max(160)).max(3).default([])
});
export type AnswerMeta = z.infer<typeof AnswerMetaSchema>;

export const StructuredCitationSchema = z.object({
  doc: z.string().trim().min(1),
  page: z.coerce.number().int().positive()
});
export type StructuredCitation = z.infer<typeof StructuredCitationSchema>;

export const StructuredAnswerSchema = z.object({
  found: z.boolean(),
  answer: z.string(),
  citations: z.array(StructuredCitationSchema).default([]),
  visual: z.unknown().nullable().optional().default(null)
});
export type StructuredAnswer = z.infer<typeof StructuredAnswerSchema>;

export const WorkspaceActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    name: z.string().trim().min(1).max(60).transform(stripControlChars)
  }),
  z.object({
    action: z.literal("update"),
    workspace_id: z.string().min(1).max(64),
    name: z.string().trim().min(1).max(60).transform(stripControlChars).optional()
  }),
  z.object({
    action: z.literal("attach"),
    workspace_id: z.string().min(1).max(64),
    doc_id: z.string().min(1).max(128).optional(),
    doc_hash: z.string().regex(/^[a-f0-9]{64}$/).optional()
  }),
  z.object({
    action: z.literal("detach"),
    workspace_id: z.string().min(1).max(64),
    doc_id: z.string().min(1).max(128)
  })
]);

export interface ParsedBlock {
  type: "heading" | "paragraph" | "table" | "qa" | "message" | "list";
  text: string;
  heading_path: string[];
  page?: number | null;
  bbox?: BBox | null;
  level?: number;
}

export interface RetrievedSource {
  index: number;
  chunk_id: string;
  doc_id: string;
  doc_title: string;
  text: string;
  heading_path: string[];
  page?: number | null;
  is_paginated?: boolean;
  bbox?: BBox | null;
  highlight_start: number;
  highlight_end: number;
  pinned?: boolean;
  why?: string;
}

export interface UsageSummary {
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  neurons_used: number;
}

export type SSEEvent =
  | { type: "stage.start"; stage: string; ts: number }
  | { type: "stage.end"; stage: string; ms: number; ts: number; detail?: string }
  | {
      type: "router";
      llm_provider: string;
      llm_model: string;
      banner?: string;
    }
  | { type: "sources"; sources: RetrievedSource[] }
  | { type: "answer.delta"; delta: string }
  | { type: "viz"; viz: VizSpec; grounded: boolean }
  | { type: "usage"; usage: UsageSummary }
  | {
      type: "done";
      answerable: "yes" | "partial" | "no";
      confidence: number;
      llm_calls_used: number;
      actual_cost_usd: 0;
      shadow_cost_usd: number;
      cache_hit: boolean;
      total_ms: number;
    }
  | {
      type: "error";
      code: string;
      message: string;
      partial_answer?: string;
      retryable: boolean;
    };
