import { getConfig } from "@inkwell/core";
import { GeminiLLMClient, GroqLLMClient } from "@inkwell/providers";

async function probeGemini() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { provider: "gemini", status: "skipped (no GEMINI_API_KEY)" };
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const client = new GeminiLLMClient(key, model);
  const t0 = Date.now();
  let text = "";
  let usage = { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0 };
  for await (const ev of client.streamChat({
    system: "Reply concisely in one short sentence.",
    messages: [{ role: "user", content: "Say OK and state 2+2." }],
    maxTokens: 64
  })) {
    if (ev.delta) text += ev.delta;
    if (ev.usage) usage = ev.usage;
  }
  return {
    provider: "gemini",
    status: "ok",
    model,
    ms: Date.now() - t0,
    usage,
    sample: text.trim().slice(0, 60)
  };
}

async function probeGroq() {
  const key = process.env.GROQ_API_KEY;
  if (!key) return { provider: "groq", status: "skipped (no GROQ_API_KEY)" };
  const model = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
  const effort = (process.env.GROQ_REASONING_EFFORT as "low" | "medium" | "high") || "low";
  const client = new GroqLLMClient(key, model, effort);
  const t0 = Date.now();
  let text = "";
  let usage = { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0 };
  for await (const ev of client.streamChat({
    system: "Reply concisely in one short sentence.",
    messages: [{ role: "user", content: "Say OK and state 2+2." }],
    maxTokens: 256
  })) {
    if (ev.delta) text += ev.delta;
    if (ev.usage) usage = ev.usage;
  }
  return {
    provider: "groq",
    status: "ok",
    model,
    reasoning_effort: effort,
    ms: Date.now() - t0,
    usage,
    sample: text.trim().slice(0, 60)
  };
}

async function probeCloudflare() {
  const account = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_AI_TOKEN;
  if (!account || !token) {
    return { provider: "cloudflare", status: "skipped (no CF_ACCOUNT_ID/CF_AI_TOKEN)" };
  }
  const cfg = getConfig().providers;
  const model = process.env.CF_FALLBACK_LLM || cfg.llms.cloudflare_fallback_order[0]!;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: "Say OK." }],
      max_tokens: 32
    })
  });
  return { provider: "cloudflare", model, status: res.ok ? "ok" : `http_${res.status}` };
}

async function main() {
  const results = await Promise.all([
    probeGemini().catch((e) => ({ provider: "gemini", status: "error", error: String(e) })),
    probeGroq().catch((e) => ({ provider: "groq", status: "error", error: String(e) })),
    probeCloudflare().catch((e) => ({ provider: "cloudflare", status: "error", error: String(e) }))
  ]);
  console.log(JSON.stringify({ probed_at: new Date().toISOString(), results }, null, 2));
}

void main();
