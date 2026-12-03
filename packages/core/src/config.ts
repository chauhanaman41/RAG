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

export const ProvidersConfigSchema = z.object({
  version: z.string(),
  providers: z.array(ProviderRegisterEntrySchema),
  llms: z.object({
    primary: z.string(),
    fallback: z.string()
  })
});

export const ModelPricingSchema = z.object({
  provider: z.string(),
  kind: z.literal("llm"),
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

export const LimitsConfigSchema = z.object({
  version: z.string(),
  per_ip: z.object({
    queries_per_min: z.number().int().positive(),
    docs_per_hr: z.number().int().positive()
  }),
  session_advisory: z.object({
    max_files: z.number().int().positive(),
    max_file_bytes: z.number().int().positive(),
    max_workspace_chars: z.number().int().positive(),
    max_workspaces: z.number().int().positive(),
    ttl_days: z.number().int().positive(),
    touch_debounce_seconds: z.number().int().positive()
  }),
  payload_bounds: z.object({
    max_question_chars: z.number().int().positive(),
    max_context_chars_gemini: z.number().int().positive(),
    max_context_chars_groq: z.number().int().positive(),
    cache_ttl_seconds: z.number().int().positive()
  }),
  groq: z.object({
    rpm: z.number().int().positive(),
    rpd: z.number().int().positive(),
    tpm: z.number().int().positive(),
    tpd: z.number().int().positive(),
    reasoning_effort: z.enum(["low", "medium", "high"])
  }),
  cron: z.object({
    staleness_hours: z.number().int().positive()
  }),
  blocked_countries: z.array(z.string().length(2))
});

export type ProvidersConfig = z.infer<typeof ProvidersConfigSchema>;
export type ProviderRegisterEntry = z.infer<typeof ProviderRegisterEntrySchema>;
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
  maxWorkspaceChars: number;
  maxFileBytes: number;
  maxWorkspaces: number;
  ttlDays: number;
  geminiContextChars: number;
  groqContextChars: number;
  groqTpm: number;
  groqTpd: number;
  queriesPerMin: number;
  docsPerHr: number;
  cacheTtlSeconds: number;
}

export function computeCapacityStats(cfg: AppConfig = getConfig()): CapacityStats {
  const { session_advisory: sess, payload_bounds: bounds, per_ip: perIp, groq } = cfg.limits;
  return {
    maxWorkspaceChars: sess.max_workspace_chars,
    maxFileBytes: sess.max_file_bytes,
    maxWorkspaces: sess.max_workspaces,
    ttlDays: sess.ttl_days,
    geminiContextChars: bounds.max_context_chars_gemini,
    groqContextChars: bounds.max_context_chars_groq,
    groqTpm: groq.tpm,
    groqTpd: groq.tpd,
    queriesPerMin: perIp.queries_per_min,
    docsPerHr: perIp.docs_per_hr,
    cacheTtlSeconds: bounds.cache_ttl_seconds
  };
}
