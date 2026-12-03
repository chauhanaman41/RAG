import {
  estimateNeurons,
  getConfig,
  resolveIpCeilings,
  type ModeId
} from "@inkwell/core";
import {
  CloudflareEmbeddingClient,
  CloudflareLLMClient,
  CloudflareRerankClient
} from "./clients/cloudflare";
import { GeminiLLMClient, GroqLLMClient } from "./clients/llm";
import { CohereRerankClient, JinaRerankClient } from "./clients/rerankers";
import { MemoryStateStore, UpstashStateStore } from "./stores/state";
import { MemoryVectorStore, QdrantVectorStore } from "./stores/vector";
import type {
  EmbeddingClient,
  LLMClient,
  RerankClient,
  StateStore,
  VectorStore
} from "./types";

interface CircuitState {
  failures: number;
  openUntil: number;
}

export interface RouterOverrides {
  state?: StateStore;
  vector?: VectorStore;
  embedder?: EmbeddingClient;
  rerankers?: Partial<Record<"cloudflare" | "jina" | "cohere", RerankClient | null>>;
  llms?: Partial<Record<"gemini" | "groq" | "cloudflare", LLMClient | null>>;
  allowLocalFallback?: boolean;
}

function cleanEnv(val: string | undefined): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim().replace(/^["']|["']$/g, "");
  return trimmed || undefined;
}

export function utcDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export class ProviderRouter {
  readonly state: StateStore;
  readonly vector: VectorStore;
  readonly embedder: EmbeddingClient;
  readonly rerankers: Record<"cloudflare" | "jina" | "cohere", RerankClient | null>;
  readonly llms: Record<"gemini" | "groq" | "cloudflare", LLMClient | null>;
  private circuits = new Map<string, CircuitState>();

  constructor(overrides: RouterOverrides = {}) {
    const env = process.env;
    const cfg = getConfig();

    const upstashUrl = cleanEnv(env.UPSTASH_REDIS_REST_URL);
    const upstashToken = cleanEnv(env.UPSTASH_REDIS_REST_TOKEN);
    const qdrantUrl = cleanEnv(env.QDRANT_URL);
    const qdrantKey = cleanEnv(env.QDRANT_API_KEY) ?? "";
    const qdrantCol = cleanEnv(env.QDRANT_COLLECTION) || "inkwell_v1";

    this.state =
      overrides.state ??
      (upstashUrl && upstashToken
        ? new UpstashStateStore(upstashUrl, upstashToken)
        : new MemoryStateStore());

    this.vector =
      overrides.vector ??
      (qdrantUrl
        ? new QdrantVectorStore(qdrantUrl, qdrantKey, qdrantCol)
        : new MemoryVectorStore());

    const cfAccount = cleanEnv(env.CF_ACCOUNT_ID);
    const cfToken = cleanEnv(env.CF_AI_TOKEN);
    const jinaKey = cleanEnv(env.JINA_API_KEY);
    const cohereKey = cleanEnv(env.COHERE_API_KEY);
    const geminiKey = cleanEnv(env.GEMINI_API_KEY);
    const groqKey = cleanEnv(env.GROQ_API_KEY);

    this.embedder =
      overrides.embedder ??
      new CloudflareEmbeddingClient(
        cfAccount,
        cfToken,
        cleanEnv(env.EMBED_MODEL) || "@cf/baai/bge-m3"
      );

    this.rerankers = {
      cloudflare:
        overrides.rerankers?.cloudflare !== undefined
          ? overrides.rerankers.cloudflare
          : new CloudflareRerankClient(
              cfAccount,
              cfToken,
              cleanEnv(env.CF_RERANK_MODEL) || "@cf/baai/bge-reranker-base"
            ),
      jina:
        overrides.rerankers?.jina !== undefined
          ? overrides.rerankers.jina
          : jinaKey
            ? new JinaRerankClient(jinaKey, cleanEnv(env.JINA_RERANK_MODEL) || "jina-reranker-v3.5")
            : null,
      cohere:
        overrides.rerankers?.cohere !== undefined
          ? overrides.rerankers.cohere
          : cohereKey
            ? new CohereRerankClient(cohereKey)
            : null
    };

    this.llms = {
      gemini:
        overrides.llms?.gemini !== undefined
          ? overrides.llms.gemini
          : geminiKey
            ? new GeminiLLMClient(geminiKey, cleanEnv(env.GEMINI_MODEL) || "gemini-3.5-flash-lite")
            : null,
      groq:
        overrides.llms?.groq !== undefined
          ? overrides.llms.groq
          : groqKey
            ? new GroqLLMClient(
                groqKey,
                cleanEnv(env.GROQ_MODEL) || "openai/gpt-oss-120b",
                (cleanEnv(env.GROQ_REASONING_EFFORT) as "low" | "medium" | "high") ||
                  cfg.limits.groq.reasoning_effort
              )
            : null,
      cloudflare:
        overrides.llms?.cloudflare !== undefined
          ? overrides.llms.cloudflare
          : cfAccount && cfToken
            ? new CloudflareLLMClient(
                cfAccount,
                cfToken,
                cleanEnv(env.CF_FALLBACK_LLM) || cfg.providers.llms.cloudflare_fallback_order[0]
              )
            : null
    };
  }

  isCircuitOpen(providerId: string): boolean {
    const c = this.circuits.get(providerId);
    if (!c) return false;
    if (Date.now() > c.openUntil) {
      this.circuits.delete(providerId);
      return false;
    }
    return c.failures >= 3;
  }

  recordSuccess(providerId: string): void {
    this.circuits.delete(providerId);
  }

  recordFailure(providerId: string): void {
    const cur = this.circuits.get(providerId) ?? { failures: 0, openUntil: 0 };
    cur.failures += 1;
    if (cur.failures >= 3) {
      cur.openUntil = Date.now() + 60_000;
    }
    this.circuits.set(providerId, cur);
  }

  async reserveNeurons(
    pool: "ingest" | "query" | "fallback_llm",
    ip: string,
    worstCaseNeurons: number
  ): Promise<{
    ok: boolean;
    reason?: string;
    ipKey: string;
    poolKey: string;
    reserved: number;
    natLabel: string | null;
  }> {
    if (worstCaseNeurons <= 0) {
      return { ok: true, ipKey: "", poolKey: "", reserved: 0, natLabel: null };
    }

    const cfg = getConfig().limits;
    const day = utcDayKey();
    const ttl = cfg.cloudflare_pools.key_ttl_seconds;
    const poolCeiling = cfg.cloudflare_pools[pool];
    const ipLimits = resolveIpCeilings(ip);
    const ipCeiling =
      pool === "ingest"
        ? ipLimits.ingestNeuronsDay
        : pool === "query"
          ? ipLimits.queryNeuronsDay
          : cfg.per_ip.query_neurons_day * 2;

    const ipKey = `cf:ip:${pool}:${day}:${ip}`;
    const poolKey = `cf:pool:${pool}:${day}`;

    const ipRes = await this.state.reserve(ipKey, worstCaseNeurons, ipCeiling, ttl);
    if (!ipRes.ok) {
      return {
        ok: false,
        reason: `Per-IP daily ${pool} neuron ceiling reached`,
        ipKey,
        poolKey,
        reserved: 0,
        natLabel: ipLimits.natLabel
      };
    }

    const poolRes = await this.state.reserve(poolKey, worstCaseNeurons, poolCeiling, ttl);
    if (!poolRes.ok) {
      await this.state.refund(ipKey, worstCaseNeurons);
      return {
        ok: false,
        reason: `Global daily ${pool} neuron pool exhausted`,
        ipKey,
        poolKey,
        reserved: 0,
        natLabel: ipLimits.natLabel
      };
    }

    if (ipLimits.natLabel) {
      console.info(
        JSON.stringify({
          event: "nat_allowlist_spend",
          nat_label: ipLimits.natLabel,
          pool,
          neurons_reserved: worstCaseNeurons
        })
      );
    }

    return {
      ok: true,
      ipKey,
      poolKey,
      reserved: worstCaseNeurons,
      natLabel: ipLimits.natLabel
    };
  }

  async settleNeurons(
    reservation: { ipKey: string; poolKey: string; reserved: number },
    actualNeurons: number
  ): Promise<void> {
    if (reservation.reserved <= 0) return;
    const refundAmt = Math.max(0, reservation.reserved - actualNeurons);
    if (refundAmt > 0) {
      await Promise.all([
        this.state.refund(reservation.ipKey, refundAmt),
        this.state.refund(reservation.poolKey, refundAmt)
      ]);
    }
    if (reservation.reserved > 0) {
      const drift = Math.abs(actualNeurons - reservation.reserved) / reservation.reserved;
      if (drift > 0.2) {
        console.warn(
          JSON.stringify({
            event: "calibration_drift",
            reserved: reservation.reserved,
            actual: actualNeurons,
            drift_pct: Number((drift * 100).toFixed(1))
          })
        );
      }
    }
  }

  async selectRerankChain(
    mode: ModeId,
    preferred?: "auto" | "cloudflare" | "jina" | "cohere"
  ): Promise<RerankClient[]> {
    const chain: RerankClient[] = [];
    const jinaLimit = getConfig().limits.jina.lifetime_token_grant;
    const jinaUsed = await this.state.getInt("jina:tokens_used");

    const addIfReady = (id: "cloudflare" | "jina" | "cohere") => {
      if (mode === "private" && (id === "jina" || id === "cohere")) return;
      if (id === "jina" && jinaUsed >= jinaLimit) return;
      if (this.isCircuitOpen(`rerank:${id}`)) return;
      const client = this.rerankers[id];
      if (client) chain.push(client);
    };

    if (preferred && preferred !== "auto") addIfReady(preferred);
    addIfReady("cloudflare");
    if (mode === "standard") {
      addIfReady("jina");
      addIfReady("cohere");
    }

    // Deduplicate while preserving order
    return chain.filter((c, idx) => chain.findIndex((x) => x.model === c.model) === idx);
  }

  async selectLlmChain(mode: ModeId, estimatedTokens: number): Promise<LLMClient[]> {
    const cfg = getConfig().limits;
    const day = utcDayKey();
    const order = getConfig().providers.llms[mode];
    const chain: LLMClient[] = [];

    for (const id of order) {
      if (id !== "gemini" && id !== "groq" && id !== "cloudflare") continue;
      if (this.isCircuitOpen(`llm:${id}`)) continue;
      const client = this.llms[id];
      if (!client || !client.supportsMode(mode)) continue;

      if (id === "groq") {
        const tpmCheck = await this.state.recordRollingTokens(
          "groq:tpm",
          estimatedTokens,
          cfg.groq.tpm,
          60
        );
        const tpdUsed = await this.state.getInt(`groq:tpd:${day}`);
        if (!tpmCheck.allowed || tpdUsed + estimatedTokens > cfg.groq.tpd) {
          continue; // Immediate spillover to next provider (Cloudflare)
        }
      }
      chain.push(client);
    }

    return chain;
  }

  async recordGroqTpd(tokens: number): Promise<void> {
    if (tokens <= 0) return;
    await this.state.incrBy(`groq:tpd:${utcDayKey()}`, tokens, 172800);
  }

  async recordJinaTokens(tokens: number): Promise<void> {
    if (tokens <= 0) return;
    await this.state.incrBy("jina:tokens_used", tokens);
  }

  hasConfiguredLlm(mode: ModeId): boolean {
    const order = getConfig().providers.llms[mode];
    return order.some((id) => {
      if (id !== "gemini" && id !== "groq" && id !== "cloudflare") return false;
      const client = this.llms[id];
      return Boolean(client && client.supportsMode(mode));
    });
  }

  async getStatus(includeOwnerDetails: boolean): Promise<Record<string, unknown>> {
    const cfg = getConfig();
    const day = utcDayKey();
    const lastHeartbeat = await this.state.getJson<string>("cron:last_heartbeat_at");
    const lastPurge = await this.state.getJson<string>("cron:last_purge_at");
    const stalenessMs = cfg.limits.cron.staleness_hours * 3600 * 1000;
    const stale =
      !lastHeartbeat || Date.now() - Date.parse(lastHeartbeat) > stalenessMs;

    const configured = {
      llm_standard: this.hasConfiguredLlm("standard"),
      llm_private: this.hasConfiguredLlm("private"),
      cloudflare_ai: !this.embedder.isLocalFallback,
      vector_db: !(this.vector instanceof MemoryVectorStore),
      redis: !(this.state instanceof MemoryStateStore)
    };

    const baseStatus = {
      ok: true,
      mode_defaults: { standard: "gemini", private: "groq" },
      configured,
      providers: cfg.providers.providers.map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        operational: !this.isCircuitOpen(`llm:${p.id}`) && !this.isCircuitOpen(`rerank:${p.id}`),
        training_policy: p.training_policy
      }))
    };

    if (!includeOwnerDetails) {
      return baseStatus;
    }

    const [ingestUsed, queryUsed, fallbackUsed, groqTpd, jinaUsed] = await Promise.all([
      this.state.getInt(`cf:pool:ingest:${day}`),
      this.state.getInt(`cf:pool:query:${day}`),
      this.state.getInt(`cf:pool:fallback_llm:${day}`),
      this.state.getInt(`groq:tpd:${day}`),
      this.state.getInt("jina:tokens_used")
    ]);

    return {
      ...baseStatus,
      utc_day: day,
      pools: {
        ingest: { used: ingestUsed, limit: cfg.limits.cloudflare_pools.ingest },
        query: { used: queryUsed, limit: cfg.limits.cloudflare_pools.query },
        fallback_llm: { used: fallbackUsed, limit: cfg.limits.cloudflare_pools.fallback_llm }
      },
      groq_tpd: { used: groqTpd, limit: cfg.limits.groq.tpd },
      jina_lifetime_tokens: { used: jinaUsed, limit: cfg.limits.jina.lifetime_token_grant },
      last_heartbeat_at: lastHeartbeat,
      last_purge_at: lastPurge,
      cron_stale: stale
    };
  }

  estimateQueryRerankNeurons(tokens: number): number {
    return estimateNeurons("@cf/baai/bge-reranker-base", tokens, 0);
  }
}

declare global {
  var __inkwellRouter: ProviderRouter | undefined;
}

export function getSharedRouter(): ProviderRouter {
  if (!globalThis.__inkwellRouter) {
    globalThis.__inkwellRouter = new ProviderRouter();
  }
  return globalThis.__inkwellRouter;
}
