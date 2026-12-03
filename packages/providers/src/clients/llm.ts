import { estimateTokens, getModelMaxTokens } from "@inkwell/core";
import type { LLMChatRequest, LLMClient, LLMStreamChunk } from "../types";

async function* parseSseStream(
  body: ReadableStream<Uint8Array>
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        yield payload;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class GeminiLLMClient implements LLMClient {
  readonly id = "gemini" as const;
  readonly model: string;

  constructor(
    private apiKey: string,
    model = "gemini-2.5-flash"
  ) {
    this.model = model.replace(/^models\//, "");
  }

  async *streamChat(req: LLMChatRequest): AsyncIterable<LLMStreamChunk> {
    const maxOutputTokens = Math.min(req.maxTokens, getModelMaxTokens(this.model, 8192));
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:streamGenerateContent?alt=sse`;

    const res = await fetch(url, {
      method: "POST",
      signal: req.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: req.system }] },
        contents: req.messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }]
        })),
        generationConfig: {
          maxOutputTokens,
          temperature: req.temperature ?? 0.2,
          ...(req.jsonMode ? { responseMimeType: "application/json" } : {})
        }
      })
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      const err = new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }

    let inputTokens = estimateTokens(req.system + req.messages.map((m) => m.content).join("\n"));
    let outputTokens = 0;
    let reasoningTokens = 0;
    let accumulated = "";
    let lastFinishReason: string | undefined;

    for await (const raw of parseSseStream(res.body)) {
      if (req.signal?.aborted) break;
      let chunk: {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string; thought?: boolean }> };
          finishReason?: string;
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
        };
      };
      try {
        chunk = JSON.parse(raw);
      } catch {
        continue;
      }

      const candidate = chunk.candidates?.[0];
      if (candidate?.finishReason) {
        lastFinishReason = candidate.finishReason;
      }
      const parts = candidate?.content?.parts ?? [];
      for (const p of parts) {
        if (p.text && !p.thought) {
          accumulated += p.text;
          yield { delta: p.text };
        }
      }
      if (chunk.usageMetadata) {
        inputTokens = chunk.usageMetadata.promptTokenCount ?? inputTokens;
        outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens;
        reasoningTokens = chunk.usageMetadata.thoughtsTokenCount ?? reasoningTokens;
      }
    }

    yield {
      done: true,
      finishReason: lastFinishReason,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens || estimateTokens(accumulated),
        reasoning_tokens: reasoningTokens
      }
    };
  }
}

export class GroqLLMClient implements LLMClient {
  readonly id = "groq" as const;
  readonly model: string;
  private reasoningEffort: "low" | "medium" | "high";

  constructor(
    private apiKey: string,
    model = "openai/gpt-oss-120b",
    reasoningEffort: "low" | "medium" | "high" = "low"
  ) {
    this.model = model;
    this.reasoningEffort = reasoningEffort;
  }

  async *streamChat(req: LLMChatRequest): AsyncIterable<LLMStreamChunk> {
    const maxTokens = Math.min(req.maxTokens, getModelMaxTokens(this.model, 1500));
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      signal: req.signal,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: "system", content: req.system }, ...req.messages],
        max_tokens: maxTokens,
        temperature: req.temperature ?? 0.2,
        reasoning_effort: this.reasoningEffort,
        stream: true,
        stream_options: { include_usage: true }
      })
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      const err = new Error(`Groq HTTP ${res.status}: ${errText.slice(0, 200)}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }

    let inputTokens = estimateTokens(req.system + req.messages.map((m) => m.content).join("\n"));
    let outputTokens = 0;
    let reasoningTokens = 0;
    let accumulated = "";
    let lastFinishReason: string | undefined;

    for await (const raw of parseSseStream(res.body)) {
      if (req.signal?.aborted) break;
      let chunk: {
        choices?: Array<{ delta?: { content?: string | null }; finish_reason?: string | null }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          completion_tokens_details?: { reasoning_tokens?: number };
        };
      };
      try {
        chunk = JSON.parse(raw);
      } catch {
        continue;
      }
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) {
        lastFinishReason = choice.finish_reason === "length" ? "MAX_TOKENS" : choice.finish_reason;
      }
      const delta = choice?.delta?.content;
      if (delta) {
        accumulated += delta;
        yield { delta };
      }
      if (chunk.usage) {
        inputTokens = chunk.usage.prompt_tokens ?? inputTokens;
        outputTokens = chunk.usage.completion_tokens ?? outputTokens;
        reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens ?? reasoningTokens;
      }
    }

    yield {
      done: true,
      finishReason: lastFinishReason,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens || estimateTokens(accumulated),
        reasoning_tokens: reasoningTokens
      }
    };
  }
}
