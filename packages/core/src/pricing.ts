import { getConfig } from "./config";

export function estimateNeurons(
  modelId: string,
  inputTokens: number,
  outputTokens = 0
): number {
  const model = getConfig().pricing.models[modelId];
  if (!model) return 0;
  const raw =
    (inputTokens / 1_000_000) * model.neurons_per_1m_input +
    (outputTokens / 1_000_000) * model.neurons_per_1m_output;
  return Math.max(raw > 0 ? 1 : 0, Math.ceil(raw));
}

export function calculateShadowCostUsd(
  usages: Array<{ model: string; input_tokens: number; output_tokens: number }>
): number {
  const models = getConfig().pricing.models;
  let total = 0;
  for (const u of usages) {
    const m = models[u.model];
    if (!m) continue;
    total +=
      (u.input_tokens / 1_000_000) * m.shadow_usd_per_1m_input +
      (u.output_tokens / 1_000_000) * m.shadow_usd_per_1m_output;
  }
  return Number(total.toFixed(6));
}

export function getModelMaxTokens(modelId: string, fallback = 768): number {
  return getConfig().pricing.models[modelId]?.max_tokens ?? fallback;
}
