import { getConfig, type ProviderRegisterEntry, type ProvidersConfig } from "./config";

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

export function isCheckedWithinDays(checkedOn: string, maxDays = 90, now: Date = new Date()): boolean {
  const checkedMs = Date.parse(`${checkedOn}T00:00:00Z`);
  if (!Number.isFinite(checkedMs)) return false;
  const diff = now.getTime() - checkedMs;
  return diff >= -24 * 60 * 60 * 1000 && diff <= maxDays * 24 * 60 * 60 * 1000;
}

export function isEligibleNoTraining(entry: ProviderRegisterEntry | undefined, now: Date = new Date()): boolean {
  if (!entry) return false;
  return entry.training_policy === "no-training" && isCheckedWithinDays(entry.checked_on, 90, now);
}

export function validateProviderRegister(
  cfg: ProvidersConfig = getConfig().providers,
  now: Date = new Date()
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const allowedIds = new Set(["gemini", "groq", "upstash", "vercel"]);
  for (const p of cfg.providers) {
    if (!allowedIds.has(p.id)) {
      errors.push(`Unexpected provider in register: ${p.id}`);
    }
    try {
      new URL(p.source_url);
    } catch {
      errors.push(`Provider ${p.id} has invalid source_url: ${p.source_url}`);
    }
    if (p.training_policy === "no-training" && !isCheckedWithinDays(p.checked_on, 90, now)) {
      errors.push(`Provider ${p.id} is marked no-training but checked_on (${p.checked_on}) is older than 90 days.`);
    }
  }
  return { valid: errors.length === 0, errors };
}

function describePolicy(entry: ProviderRegisterEntry | undefined, now: Date): string {
  if (!entry) return "status unavailable";
  if (isEligibleNoTraining(entry, now)) {
    return `no-training verified (${entry.checked_on})`;
  }
  if (entry.training_policy === "trains") {
    return "allows product improvement/training";
  }
  if (entry.training_policy === "opted-out") {
    return `opted out${entry.opt_out_recorded_on ? ` on ${entry.opt_out_recorded_on}` : ""}`;
  }
  return "DPA training clause pending verification";
}

export interface PrivacyNotices {
  all_modes: string;
  inference: string;
}

export function buildPrivacyNotices(
  cfg: ProvidersConfig = getConfig().providers,
  now: Date = new Date()
): PrivacyNotices {
  const byId = new Map(cfg.providers.map((p) => [p.id, p]));
  const vercel = byId.get("vercel");
  const upstash = byId.get("upstash");
  const gemini = byId.get("gemini");
  const groq = byId.get("groq");

  const vercelOptOut = vercel?.opt_out_recorded_on
    ? `opted out on ${vercel.opt_out_recorded_on}`
    : "a self-serve opt-out exists (opt-out not yet recorded in register)";

  const all_modes =
    `Hosted on Vercel Hobby: by default, Hobby allows user content to be used for AI model training and shared with third parties for training; ` +
    `${vercelOptOut}, though Hobby accounts cannot opt out of non-training product-improvement use. ` +
    `Workspace documents and 24-hour query caches are stored in Upstash Redis (audit logs may include IP addresses; ${describePolicy(upstash, now)}). ` +
    `Notebooks expire 7 days after last activity; use Delete my data to erase Redis session documents and local IndexedDB files immediately.`;

  const inference =
    `Primary grounded inference uses Google Gemini (${describePolicy(gemini, now)}), ` +
    `with automatic fallback to Groq (${describePolicy(groq, now)}) when Gemini hits rate/quota limits or server errors.`;

  return { all_modes, inference };
}

/**
 * CI check ensuring no generated notice claims "no-training" unless backed by a fresh verified register entry.
 */
export function auditPrivacyNotices(
  notices: PrivacyNotices,
  cfg: ProvidersConfig = getConfig().providers,
  now: Date = new Date()
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const combined = `${notices.all_modes}\n${notices.inference}`;

  if (/\b(qdrant|cloudflare|jina|cohere)\b/i.test(combined)) {
    errors.push("Privacy notices must not reference removed providers (Qdrant, Cloudflare, Jina, or Cohere).");
  }

  for (const p of cfg.providers) {
    const escaped = p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentionWithNoTrain = new RegExp(`${escaped}[^.\\n]{0,120}\\bno[-\\s]?training\\b`, "i");
    if (mentionWithNoTrain.test(combined) && !isEligibleNoTraining(p, now)) {
      errors.push(
        `Privacy notice makes a no-training claim for ${p.name}, but register training_policy is "${p.training_policy}" (checked ${p.checked_on}).`
      );
    }
  }

  if (NINETY_DAYS_MS <= 0) errors.push("Invalid constant");
  return { valid: errors.length === 0, errors };
}
