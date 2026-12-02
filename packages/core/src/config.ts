import { z } from "zod";
import providersJson from "../../../config/providers.json";
import pricingJson from "../../../config/pricing.json";
import limitsJson from "../../../config/limits.json";

export const TrainingPolicySchema = z.enum([
  "no-training",
  "trains",
  "opted-out",
  "unverified"
]);

export const ProviderRegisterEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  data_location: z.string(),
  training_policy: TrainingPolicySchema,
  opt_out_recorded_on: z.string().nullable(),
  source_url: z.string().url(),
  checked_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reset_utc: z.string().nullable(),
  notes: z.string()
});

export const RerankerThresholdsSchema = z.object({
  model: z.string(),
  refuse_below: z.number().min(0).max(1),
  confident_above: z.number().min(0).max(1),
  verify_weak_below: z.number().min(0).max(1)
});

export const ProvidersConfigSchema = z.object({
  version: z.string(),
  providers: z.array(ProviderRegisterEntrySchema),
  rerankers: z.record(RerankerThresholdsSchema),
  dense_refuse_below: z.number().min(0).max(1),
  llms: z.object({
    standard: z.array(z.string()),
    private: z.array(z.string()),
    cloudflare_fallback_order: z.array(z.string())
  })
});

export const ModelPricingSchema = z.object({
  provider: z.string(),
  kind: z.enum(["embed", "rerank", "llm"]),
  neurons_per_1m_input: z.number().nonnegative(),
  neurons_per_1m_output: z.number().nonnegative(),
  shadow_usd_per_1m_input: z.number().nonnegative(),
  shadow_usd_per_1m_output: z.number().nonnegative(),
  max_tokens: z.number().int().positive()
});

export const PricingConfigSchema = z.object({
  version: z.string(),
  actual_cost_usd: z.literal(0),
  models: z.record(ModelPricingSchema)
});

export const NatAllowlistEntrySchema = z.object({
  label: z.string(),
  expected_users: z.number().int().positive()
});

export const PresetConfigSchema = z.object({
  label: z.string(),
  max_llm_calls: z.number().int().min(1).max(3),
  uses_planner: z.boolean(),
  uses_summaries: z.boolean(),
  standard_only: z.boolean(),
  requires_deep_index: z.boolean().optional()
});

export const LimitsConfigSchema = z.object({
  version: z.string(),
  cloudflare_pools: z.object({
    daily_total: z.number().int().positive(),
    ingest: z.number().int().positive(),
    query: z.number().int().positive(),
    fallback_llm: z.number().int().positive(),
    buffer: z.number().int().nonnegative(),
    key_ttl_seconds: z.number().int().positive()
  }),
  per_ip: z.object({
    query_neurons_day: z.number().int().positive(),
    ingest_neurons_day: z.number().int().positive(),
    queries_per_min: z.number().int().positive(),
    docs_per_hr: z.number().int().positive(),
    summary_sections_day: z.number().int().positive(),
    deep_index_chunks_day: z.number().int().positive()
  }),
  nat_allowlist: z.record(NatAllowlistEntrySchema),
  nat_max_pool_share: z.number().positive().max(1),
  session_advisory: z.object({
    max_files: z.number().int().positive(),
    max_file_bytes: z.number().int().positive(),
    max_chunks: z.number().int().positive(),
    max_workspaces: z.number().int().positive(),
    ttl_days: z.number().int().positive(),
    touch_debounce_seconds: z.number().int().positive(),
    summary_sections_day: z.number().int().positive(),
    deep_index_chunks_day: z.number().int().positive()
  }),
  payload_bounds: z.object({
    batch_max_chunks: z.number().int().positive(),
    batch_max_bytes: z.number().int().positive(),
    max_chunk_tokens: z.number().int().positive(),
    max_question_chars: z.number().int().positive(),
    max_instructions_chars: z.number().int().positive(),
    max_context_tokens: z.number().int().positive(),
    max_pin_tokens: z.number().int().positive(),
    max_answer_words: z.number().int().positive(),
    chat_history_turns: z.number().int().positive(),
    cache_ttl_seconds: z.number().int().positive()
  }),
  chunking: z.object({
    target_tokens: z.number().int().positive(),
    max_tokens: z.number().int().positive(),
    min_tokens: z.number().int().positive(),
    overlap_tokens: z.number().int().nonnegative(),
    top_keywords: z.number().int().positive(),
    max_entities: z.number().int().positive(),
    sparse_buckets: z.number().int().positive()
  }),
  retrieval: z.object({
    dense_top_k: z.number().int().positive(),
    sparse_top_k: z.number().int().positive(),
    rrf_k: z.number().int().positive(),
    rrf_keep: z.number().int().positive(),
    entity_boost: z.number().nonnegative(),
    mmr_lambda: z.number().min(0).max(1),
    mmr_keep: z.number().int().positive(),
    rerank_keep: z.number().int().positive(),
    neighbor_expand_top_k: z.number().int().positive()
  }),
  groq: z.object({
    rpm: z.number().int().positive(),
    rpd: z.number().int().positive(),
    tpm: z.number().int().positive(),
    tpd: z.number().int().positive(),
    reasoning_effort: z.enum(["low", "medium", "high"])
  }),
  jina: z.object({
    lifetime_token_grant: z.number().int().positive(),
    rpm: z.number().int().positive(),
    tpm: z.number().int().positive()
  }),
  cohere: z.object({
    rpm: z.number().int().positive(),
    calls_per_month: z.number().int().positive()
  }),
  cron: z.object({
    staleness_hours: z.number().int().positive()
  }),
  blocked_countries: z.array(z.string().length(2)),
  presets: z.record(PresetConfigSchema)
});

export type ProvidersConfig = z.infer<typeof ProvidersConfigSchema>;
export type ProviderRegisterEntry = z.infer<typeof ProviderRegisterEntrySchema>;
export type RerankerThresholds = z.infer<typeof RerankerThresholdsSchema>;
export type PricingConfig = z.infer<typeof PricingConfigSchema>;
export type LimitsConfig = z.infer<typeof LimitsConfigSchema>;

export interface AppConfig {
  providers: ProvidersConfig;
  pricing: PricingConfig;
  limits: LimitsConfig;
}

let cachedConfig: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cachedConfig) {
    cachedConfig = {
      providers: ProvidersConfigSchema.parse(providersJson),
      pricing: PricingConfigSchema.parse(pricingJson),
      limits: LimitsConfigSchema.parse(limitsJson)
    };
  }
  return cachedConfig;
}

export interface CapacityStats {
  ingestPoolNeurons: number;
  queryPoolNeurons: number;
  fallbackPoolNeurons: number;
  bufferNeurons: number;
  fullDocsPerDay: number;
  typicalDocsPerDay: number;
  queriesPerDayNoRetry: number;
  queriesPerDayAllRetry: number;
  neuronsPerQueryNoRetry: number;
  neuronsPerQueryRetry: number;
  fallbackAnswersLlama8b: number;
  fallbackAnswersGptOss120b: number;
  perIpQueriesNoRetry: number;
  perIpQueriesRetry: number;
  perIpTypicalDocs: number;
}

export function computeCapacityStats(cfg: AppConfig = getConfig()): CapacityStats {
  const { cloudflare_pools: pools, per_ip: perIp } = cfg.limits;
  const embedRate = cfg.pricing.models["@cf/baai/bge-m3"]?.neurons_per_1m_input ?? 1075;
  const rerankRate = cfg.pricing.models["@cf/baai/bge-reranker-base"]?.neurons_per_1m_input ?? 283;
  const llama = cfg.pricing.models["@cf/meta/llama-3.1-8b-instruct-fast"];
  const gptOss = cfg.pricing.models["@cf/openai/gpt-oss-120b"];

  // 1,000-chunk doc (~400k tokens) vs typical 50k-token upload
  const neuronsFullDoc = Math.round((400_000 / 1_000_000) * embedRate);
  const neuronsTypicalDoc = Math.max(1, Math.round((50_000 / 1_000_000) * embedRate));

  // Query: 1 embed (~200 tok) + 20-chunk rerank (~8k tok) + verify (~2.8k tok)
  const neuronsPerQueryNoRetry = Number(
    ((200 / 1e6) * embedRate + (8000 / 1e6) * rerankRate + (2800 / 1e6) * rerankRate).toFixed(1)
  );
  // Gray-band retry runs second embed + rerank
  const neuronsPerQueryRetry = Number(
    (neuronsPerQueryNoRetry + (200 / 1e6) * embedRate + (8000 / 1e6) * rerankRate).toFixed(1)
  );

  const llamaNeurons = llama
    ? Math.max(1, Math.round((3500 / 1e6) * llama.neurons_per_1m_input + (500 / 1e6) * llama.neurons_per_1m_output))
    : 32;
  const gptOssNeurons = gptOss
    ? Math.max(1, Math.round((3500 / 1e6) * gptOss.neurons_per_1m_input + (1500 / 1e6) * gptOss.neurons_per_1m_output))
    : 213;

  return {
    ingestPoolNeurons: pools.ingest,
    queryPoolNeurons: pools.query,
    fallbackPoolNeurons: pools.fallback_llm,
    bufferNeurons: pools.buffer,
    fullDocsPerDay: Math.floor(pools.ingest / Math.max(1, neuronsFullDoc)),
    typicalDocsPerDay: Math.floor(pools.ingest / neuronsTypicalDoc),
    queriesPerDayNoRetry: Math.floor(pools.query / neuronsPerQueryNoRetry),
    queriesPerDayAllRetry: Math.floor(pools.query / neuronsPerQueryRetry),
    neuronsPerQueryNoRetry,
    neuronsPerQueryRetry,
    fallbackAnswersLlama8b: Math.floor(pools.fallback_llm / llamaNeurons),
    fallbackAnswersGptOss120b: Math.floor(pools.fallback_llm / gptOssNeurons),
    perIpQueriesNoRetry: Math.floor(perIp.query_neurons_day / neuronsPerQueryNoRetry),
    perIpQueriesRetry: Math.floor(perIp.query_neurons_day / neuronsPerQueryRetry),
    perIpTypicalDocs: Math.floor(perIp.ingest_neurons_day / neuronsTypicalDoc)
  };
}
