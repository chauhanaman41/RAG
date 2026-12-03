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

export const PresetIdSchema = z.enum([
  "fast",
  "balanced",
  "thorough",
  "overview",
  "graph"
]);
export type PresetId = z.infer<typeof PresetIdSchema>;

export const ModeIdSchema = z.enum(["standard", "private"]);
export type ModeId = z.infer<typeof ModeIdSchema>;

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

export const ChunkInputSchema = z.object({
  chunk_id: z.string().min(1).max(128),
  doc_id: z.string().min(1).max(128),
  doc_title: z.string().min(1).max(256).transform(stripControlChars),
  doc_hash: z.string().regex(/^[a-f0-9]{64}$/),
  workspace_id: z.string().min(1).max(64).default("default"),
  template: TemplateIdSchema.default("general"),
  chunk_index: z.number().int().nonnegative(),
  text: z.string().min(1).max(8000).transform(stripControlChars),
  contextual_text: z.string().min(1).max(8500).transform(stripControlChars),
  token_count: z.number().int().positive().max(600),
  heading_path: z.array(z.string().max(200).transform(stripControlChars)).max(12).default([]),
  page: z.number().int().positive().nullable().optional(),
  bbox: BBoxSchema.nullable().optional(),
  prev_id: z.string().nullable().default(null),
  next_id: z.string().nullable().default(null),
  keywords: z.array(z.string().max(80)).max(16).default([]),
  entities: z.array(z.string().max(120)).max(16).default([]),
  char_start: z.number().int().nonnegative().default(0),
  char_end: z.number().int().nonnegative().default(0)
});
export type ChunkInput = z.infer<typeof ChunkInputSchema>;

export const MAX_WORKSPACE_CHARS = 300_000;

export const UnifiedIngestSchema = z.object({
  title: z.string().trim().min(1).max(256).transform(stripControlChars),
  workspace_id: z.string().min(1).max(64).default("default"),
  text: z.string().trim().min(1).max(600_000).transform(stripControlChars),
  page_count: z.number().int().positive().nullable().optional(),
  pages: z.record(z.string().regex(/^\d+$/), z.string().transform(stripControlChars)).optional(),
  source_type: z.enum(["pdf", "docx", "txt", "md", "paste"]).default("paste")
});
export type UnifiedIngestInput = z.infer<typeof UnifiedIngestSchema>;

export const IngestBatchSchema = z.object({
  doc_id: z.string().min(1).max(128),
  doc_title: z.string().min(1).max(256).transform(stripControlChars),
  doc_hash: z.string().regex(/^[a-f0-9]{64}$/),
  workspace_id: z.string().min(1).max(64).default("default"),
  template: TemplateIdSchema.default("general"),
  page_count: z.number().int().nonnegative().nullable().optional(),
  char_count: z.number().int().nonnegative().optional(),
  total_chunks: z.number().int().positive().max(1000),
  batch_index: z.number().int().nonnegative(),
  total_batches: z.number().int().positive(),
  chunks: z
    .array(ChunkInputSchema)
    .min(1)
    .max(getConfig().limits.payload_bounds.batch_max_chunks)
});
export type IngestBatch = z.infer<typeof IngestBatchSchema>;

export const ChatTurnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(4000).transform(stripControlChars)
});
export type ChatTurn = z.infer<typeof ChatTurnSchema>;

export const LabParamsSchema = z.object({
  refuse_below: z.number().min(0).max(1).optional(),
  dense_refuse_below: z.number().min(0).max(1).optional(),
  mmr_lambda: z.number().min(0).max(1).optional(),
  rerank_keep: z.number().int().min(1).max(12).optional(),
  enable_hyde: z.boolean().optional(),
  reranker: z.enum(["auto", "cloudflare", "jina", "cohere"]).optional()
});
export type LabParams = z.infer<typeof LabParamsSchema>;

export const QueryRequestSchema = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(getConfig().limits.payload_bounds.max_question_chars)
    .transform(stripControlChars),
  workspace: z.string().min(1).max(64).default("default"),
  thread: z.enum(["ask", "chat"]).default("ask"),
  history: z
    .array(ChatTurnSchema)
    .max(getConfig().limits.payload_bounds.chat_history_turns * 2)
    .default([]),
  preset: PresetIdSchema.default("balanced"),
  pinned_doc_ids: z.array(z.string().max(128)).max(20).default([]),
  filters: z
    .object({
      doc_ids: z.array(z.string().max(128)).max(20).optional(),
      templates: z.array(TemplateIdSchema).optional()
    })
    .optional(),
  params: LabParamsSchema.optional(),
  mode: ModeIdSchema.default("standard")
});
export type QueryRequest = z.infer<typeof QueryRequestSchema>;

export const PlanOutputSchema = z.object({
  route: z.enum(["factual", "overview", "compare", "multi_hop"]),
  low_keywords: z.array(z.string().max(80)).max(10).default([]),
  high_keywords: z.array(z.string().max(80)).max(10).default([]),
  sub_questions: z.array(z.string().max(300)).min(1).max(3)
});
export type PlanOutput = z.infer<typeof PlanOutputSchema>;

export const VizSpecSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("flow"),
    title: z.string().max(120),
    nodes: z.array(z.object({ id: z.string(), label: z.string().max(80) })).min(2).max(10),
    edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().max(60).optional() })).max(15)
  }),
  z.object({
    type: z.literal("timeline"),
    title: z.string().max(120),
    events: z
      .array(
        z.object({
          date: z.string().max(40),
          label: z.string().max(80),
          value: z.number().optional()
        })
      )
      .min(2)
      .max(10)
  }),
  z.object({
    type: z.literal("bar"),
    title: z.string().max(120),
    unit: z.string().max(24).optional(),
    items: z.array(z.object({ label: z.string().max(60), value: z.number() })).min(2).max(10)
  }),
  z.object({
    type: z.literal("comparison"),
    title: z.string().max(120),
    columns: z.array(z.string().max(50)).min(2).max(4),
    rows: z
      .array(
        z.object({
          metric: z.string().max(60),
          values: z.array(z.union([z.string().max(60), z.number()]))
        })
      )
      .min(1)
      .max(10)
  }),
  z.object({
    type: z.literal("metric_cards"),
    title: z.string().max(120),
    cards: z
      .array(
        z.object({
          label: z.string().max(50),
          value: z.union([z.number(), z.string().max(40)]),
          unit: z.string().max(24).optional()
        })
      )
      .min(1)
      .max(6)
  }),
  z.object({
    type: z.literal("table"),
    title: z.string().max(120),
    headers: z.array(z.string().max(50)).min(2).max(6),
    rows: z.array(z.array(z.union([z.string().max(80), z.number()]))).min(1).max(12)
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
    name: z.string().trim().min(1).max(60).transform(stripControlChars),
    mode: z.enum(["ask", "chat"]).default("ask"),
    instructions: z.string().max(500).transform(stripControlChars).default("")
  }),
  z.object({
    action: z.literal("update"),
    workspace_id: z.string().min(1).max(64),
    name: z.string().trim().min(1).max(60).transform(stripControlChars).optional(),
    mode: z.enum(["ask", "chat"]).optional(),
    instructions: z.string().max(500).transform(stripControlChars).optional()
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

export const ChunkPatchSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("edit"),
    chunk_id: z.string().min(1),
    text: z.string().min(1).max(8000).transform(stripControlChars)
  }),
  z.object({
    action: z.literal("merge"),
    chunk_id: z.string().min(1),
    next_chunk_id: z.string().min(1)
  }),
  z.object({
    action: z.literal("split"),
    chunk_id: z.string().min(1),
    split_at: z.number().int().positive()
  }),
  z.object({
    action: z.literal("rechunk"),
    doc_id: z.string().min(1),
    template: TemplateIdSchema
  })
]);

export const EnrichRequestSchema = z.object({
  doc_id: z.string().min(1).max(128).optional(),
  workspace: z.string().min(1).max(64).default("default"),
  kind: z.enum(["summary", "deep_index", "hype"]).default("summary"),
  mode: ModeIdSchema.default("standard"),
  cursor: z.number().int().nonnegative().default(0),
  batch_size: z.number().int().min(1).max(10).default(5)
});
export type EnrichRequest = z.infer<typeof EnrichRequestSchema>;

export interface RetrievedSource {
  index: number;
  chunk_id: string;
  doc_id: string;
  doc_title: string;
  text: string;
  heading_path: string[];
  page?: number | null;
  bbox?: BBox | null;
  score: number;
  dense_score: number;
  sparse_score: number;
  rrf_score: number;
  rerank_score: number | null;
  highlight_start: number;
  highlight_end: number;
  match_type: "retrieved" | "neighbor";
  expanded_from?: number;
  pinned?: boolean;
  why?: string;
}

export interface VerifyResult {
  sentence_index: number;
  sentence: string;
  citations: number[];
  min_score: number;
  weak: boolean;
  unchecked: boolean;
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
  | { type: "plan"; plan: PlanOutput }
  | { type: "correct"; reason: string; rewritten_query: string }
  | {
      type: "router";
      mode: ModeId;
      llm_provider: string;
      llm_model: string;
      reranker: string;
      degraded_rung: number;
      banner?: string;
    }
  | { type: "sources"; sources: RetrievedSource[]; unreranked?: boolean; passages_only?: boolean }
  | { type: "answer.delta"; delta: string }
  | { type: "viz"; viz: VizSpec; grounded: boolean }
  | { type: "verify"; checks: VerifyResult[]; unchecked: boolean }
  | { type: "usage"; usage: UsageSummary }
  | {
      type: "done";
      answerable: "yes" | "partial" | "no";
      confidence: number;
      follow_ups: string[];
      llm_calls_used: number;
      actual_cost_usd: 0;
      shadow_cost_usd: number;
      cache_hit: boolean;
      degraded_rung: number;
      total_ms: number;
      ttft_ms: number | null;
    }
  | {
      type: "error";
      code: string;
      message: string;
      partial_answer?: string;
      retryable: boolean;
    };
