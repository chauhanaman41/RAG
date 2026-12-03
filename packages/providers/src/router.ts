import { getConfig, type ModeId } from "@inkwell/core";
import { GeminiLLMClient, GroqLLMClient } from "./clients/llm";
import { MemoryStateStore, UpstashStateStore } from "./stores/state";
import type { LLMClient, StateStore } from "./types";

interface CircuitState {
  failures: number;
  openUntil: number;
}

export interface RouterOverrides {
  state?: StateStore;
  llms?: Partial<Record<"gemini" | "groq", LLMClient | null>>;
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
  readonly llms: Record<"gemini" | "groq", LLMClient | null>;
  private circuits = new Map<string, CircuitState>();

  constructor(overrides: RouterOverrides = {}) {
    const env = process.env;
    const cfg = getConfig();

    const upstashUrl = cleanEnv(env.UPSTASH_REDIS_REST_URL);
    const upstashToken = cleanEnv(env.UPSTASH_REDIS_REST_TOKEN);

    this.state =
      overrides.state ??
      (upstashUrl && upstashToken
        ? new UpstashStateStore(upstashUrl, upstashToken)
        : new MemoryStateStore());

    const geminiKey = cleanEnv(env.GEMINI_API_KEY);
    const groqKey = cleanEnv(env.GROQ_API_KEY);

    this.llms = {
      gemini:
        overrides.llms?.gemini !== undefined
          ? overrides.llms.gemini
          : geminiKey
            ? new GeminiLLMClient(geminiKey, cleanEnv(env.GEMINI_MODEL) || "gemini-2.5-flash")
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

  async selectLlmChain(_mode: ModeId = "standard", estimatedTokens = 4000): Promise<LLMClient[]> {
    const cfg = getConfig().limits;
    const day = utcDayKey();
    const chain: LLMClient[] = [];

    if (this.llms.gemini && !this.isCircuitOpen("llm:gemini")) {
      chain.push(this.llms.gemini);
    }

    if (this.llms.groq && !this.isCircuitOpen("llm:groq")) {
      const tpmCheck = await this.state.recordRollingTokens(
        "groq:tpm",
        estimatedTokens,
        cfg.groq.tpm,
        60
      );
      const tpdUsed = await this.state.getInt(`groq:tpd:${day}`);
      if (tpmCheck.allowed && tpdUsed + estimatedTokens <= cfg.groq.tpd) {
        chain.push(this.llms.groq);
      }
    }

    return chain;
  }

  async recordGroqTpd(tokens: number): Promise<void> {
    if (tokens <= 0) return;
    await this.state.incrBy(`groq:tpd:${utcDayKey()}`, tokens, 172800);
  }

  hasConfiguredLlm(): boolean {
    return Boolean(this.llms.gemini || this.llms.groq);
  }

  async getStatus(includeOwnerDetails: boolean): Promise<Record<string, unknown>> {
    const cfg = getConfig();
    const day = utcDayKey();
    const lastPurge = await this.state.getJson<string>("cron:last_purge_at");

    const configured = {
      redis: !(this.state instanceof MemoryStateStore),
      gemini: Boolean(this.llms.gemini),
      groq: Boolean(this.llms.groq),
      llm_standard: this.hasConfiguredLlm()
    };

    const baseStatus = {
      ok: true,
      mode_defaults: { standard: "gemini", fallback: "groq" },
      configured,
      providers: cfg.providers.providers
        .filter((p) => ["gemini", "groq", "upstash", "vercel"].includes(p.id))
        .map((p) => ({
          id: p.id,
          name: p.name,
          role: p.role,
          operational: !this.isCircuitOpen(`llm:${p.id}`),
          training_policy: p.training_policy
        }))
    };

    if (!includeOwnerDetails) {
      return baseStatus;
    }

    const groqTpd = await this.state.getInt(`groq:tpd:${day}`);
    return {
      ...baseStatus,
      utc_day: day,
      groq_tpd: { used: groqTpd, limit: cfg.limits.groq.tpd },
      last_purge_at: lastPurge
    };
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
