import {
  capEmbeddingText,
  estimateNeurons,
  estimateTokens,
  fnv1a32,
  getModelMaxTokens,
  tokenizeWords,
  type ModeId
} from "@inkwell/core";
import type {
  EmbeddingClient,
  LLMChatRequest,
  LLMClient,
  LLMStreamChunk,
  RerankClient
} from "../types";

export function localDenseEmbed(text: string, dims = 1024): number[] {
  const vec = new Float64Array(dims);
  const words = tokenizeWords(text);

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const h = fnv1a32(w);
    const idx = h % dims;
    const sign = (h & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * 1.5;

    // Bigram
    if (i + 1 < words.length) {
      const bg = `${w}_${words[i + 1]!}`;
      const bh = fnv1a32(bg);
      const bidx = bh % dims;
      const bsign = (bh & 1) === 0 ? 1 : -1;
      vec[bidx] = (vec[bidx] ?? 0) + bsign * 1.2;
    }

    // Character trigrams for morphological matching
    if (w.length >= 4) {
      for (let c = 0; c <= w.length - 3; c++) {
        const tri = w.slice(c, c + 3);
        const th = fnv1a32(`#${tri}`);
        const tidx = th % dims;
        const tsign = (th & 1) === 0 ? 1 : -1;
        vec[tidx] = (vec[tidx] ?? 0) + tsign * 0.35;
      }
    }
  }

  let norm = 0;
  for (let i = 0; i < dims; i++) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm);
  const out = new Array<number>(dims);
  for (let i = 0; i < dims; i++) {
    out[i] = norm > 0 ? Number((vec[i]! / norm).toFixed(6)) : 0;
  }
  return out;
}

const QUERY_FILLER = new Set(["many", "much", "long", "often", "tell", "give", "explain", "describe"]);

export function localRerankScore(query: string, doc: string): number {
  const qWords = [...new Set(tokenizeWords(query))].filter((w) => !QUERY_FILLER.has(w));
  if (qWords.length === 0) return 0.05;
  const dWords = tokenizeWords(doc);
  if (dWords.length === 0) return 0.05;
  const dSet = new Set(dWords);

  let exactHits = 0;
  let partialHits = 0;
  for (const qw of qWords) {
    if (dSet.has(qw)) {
      exactHits++;
    } else if (
      qw.length >= 4 &&
      dWords.some(
        (dw) =>
          dw.includes(qw) ||
          qw.includes(dw) ||
          (dw.length >= 5 && qw.length >= 5 && dw.slice(0, 5) === qw.slice(0, 5))
      )
    ) {
      partialHits += 0.85;
    }
  }

  const matched = exactHits + partialHits;
  const coverage = matched / qWords.length;

  // Bigram phrase bonus
  let bigramBonus = 0;
  const qRaw = tokenizeWords(query);
  if (qRaw.length >= 2) {
    const docLower = doc.toLowerCase();
    let pairs = 0;
    for (let i = 0; i < qRaw.length - 1; i++) {
      if (docLower.includes(`${qRaw[i]} ${qRaw[i + 1]}`)) pairs++;
    }
    bigramBonus = (pairs / (qRaw.length - 1)) * 0.25;
  }

  // Penalize unanswerable queries where core subject/predicate terms are missing
  const missPenalty = matched < Math.ceil(qWords.length * 0.5) ? 0.5 : 1.0;
  const lexical = Math.min(0.94, Math.max(0.04, (coverage * 0.72 + bigramBonus) * missPenalty));
  // Blend with normalized subword-bigram cosine similarity for robust out-of-scope separation
  const qVec = localDenseEmbed(query);
  const dVec = localDenseEmbed(doc);
  let dot = 0;
  for (let i = 0; i < qVec.length; i++) dot += qVec[i]! * dVec[i]!;
  const raw = Math.min(0.94, Math.max(0.04, 0.55 * lexical + 0.45 * Math.max(0, dot)));
  return Number(raw.toFixed(4));
}

export class CloudflareEmbeddingClient implements EmbeddingClient {
  readonly id = "cloudflare";
  readonly model: string;
  readonly isLocalFallback: boolean;

  constructor(
    private accountId?: string,
    private apiToken?: string,
    model = "@cf/baai/bge-m3"
  ) {
    this.model = model;
    this.isLocalFallback = !(accountId && apiToken);
  }

  private async callRemoteBatch(texts: string[]): Promise<number[][]> {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/run/${this.model}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ text: texts })
      }
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const err = new Error(`Cloudflare Embed HTTP ${res.status}: ${errBody.slice(0, 140)}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    const json = (await res.json()) as {
      success: boolean;
      result?: { data?: number[][] };
      errors?: Array<{ message: string }>;
    };
    if (!json.success || !json.result?.data) {
      throw new Error(json.errors?.[0]?.message ?? "Cloudflare Embed failed");
    }
    return json.result.data;
  }

  private async embedWithBisect(
    items: Array<{ originalIdx: number; text: string }>
  ): Promise<number[][]> {
    if (items.length === 0) return [];
    try {
      return await this.callRemoteBatch(items.map((it) => it.text));
    } catch (err) {
      const status = (err as Error & { status?: number }).status;
      if (status === 400 && items.length > 1) {
        const mid = Math.floor(items.length / 2);
        const left = await this.embedWithBisect(items.slice(0, mid));
        const right = await this.embedWithBisect(items.slice(mid));
        return [...left, ...right];
      }
      if (status === 400 && items.length === 1) {
        const failing = items[0]!;
        console.error(
          JSON.stringify({
            event: "cloudflare_embed_chunk_400",
            chunk_index: failing.originalIdx,
            char_len: failing.text.length,
            reason: err instanceof Error ? err.message : "HTTP 400"
          })
        );
      }
      throw err;
    }
  }

  async embed(texts: string[]): Promise<{
    vectors: number[][];
    inputTokens: number;
    neuronsUsed: number;
  }> {
    const validItems = texts
      .map((t, idx) => ({ originalIdx: idx, text: capEmbeddingText(t, 2000, 512) }))
      .filter((it) => it.text.trim().length > 0);

    const inputTokens = validItems.reduce((acc, it) => acc + Math.max(1, estimateTokens(it.text)), 0);

    if (validItems.length === 0) {
      return {
        vectors: texts.map(() => new Array<number>(1024).fill(0)),
        inputTokens: 0,
        neuronsUsed: 0
      };
    }

    if (this.isLocalFallback) {
      const out = texts.map(() => new Array<number>(1024).fill(0));
      for (const it of validItems) {
        out[it.originalIdx] = localDenseEmbed(it.text);
      }
      return {
        vectors: out,
        inputTokens,
        neuronsUsed: estimateNeurons(this.model, inputTokens, 0)
      };
    }

    const remoteVecs = await this.embedWithBisect(validItems);
    const dims = remoteVecs[0]?.length ?? 1024;
    const aligned = texts.map(() => new Array<number>(dims).fill(0));
    validItems.forEach((it, i) => {
      if (remoteVecs[i]) aligned[it.originalIdx] = remoteVecs[i]!;
    });

    return {
      vectors: aligned,
      inputTokens,
      neuronsUsed: estimateNeurons(this.model, inputTokens, 0)
    };
  }
}

export class CloudflareRerankClient implements RerankClient {
  readonly id: "cloudflare" | "local";
  readonly model: string;
  private isLocal: boolean;

  constructor(
    private accountId?: string,
    private apiToken?: string,
    model = "@cf/baai/bge-reranker-base"
  ) {
    this.isLocal = !(accountId && apiToken);
    this.id = this.isLocal ? "local" : "cloudflare";
    this.model = this.isLocal ? "local-lexical-rerank" : model;
  }

  async rerank(
    query: string,
    documents: string[]
  ): Promise<{ scores: number[]; inputTokens: number; neuronsUsed: number }> {
    const inputTokens =
      estimateTokens(query) + documents.reduce((acc, d) => acc + estimateTokens(d), 0);

    if (this.isLocal) {
      return {
        scores: documents.map((d) => localRerankScore(query, d)),
        inputTokens,
        neuronsUsed: estimateNeurons("@cf/baai/bge-reranker-base", inputTokens, 0)
      };
    }

    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/run/${this.model}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          query,
          contexts: documents.map((d) => ({ text: d }))
        })
      }
    );
    if (!res.ok) {
      throw new Error(`Cloudflare Rerank HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      success: boolean;
      result?: { response?: Array<{ id: number; score: number }> };
    };
    if (!json.success || !json.result?.response) {
      throw new Error("Cloudflare Rerank failed");
    }
    const scores = new Array<number>(documents.length).fill(0);
    for (const item of json.result.response) {
      if (item.id >= 0 && item.id < scores.length) {
        scores[item.id] = item.score;
      }
    }
    return {
      scores,
      inputTokens,
      neuronsUsed: estimateNeurons(this.model, inputTokens, 0)
    };
  }
}

export class CloudflareLLMClient implements LLMClient {
  readonly id = "cloudflare" as const;
  readonly model: string;

  constructor(
    private accountId: string,
    private apiToken: string,
    model = "@cf/meta/llama-3.1-8b-instruct-fast"
  ) {
    this.model = model;
  }

  supportsMode(_mode: ModeId): boolean {
    return true;
  }

  async *streamChat(req: LLMChatRequest): AsyncIterable<LLMStreamChunk> {
    const maxTokens = Math.min(req.maxTokens, getModelMaxTokens(this.model, 768));
    const messages = [{ role: "system", content: req.system }, ...req.messages];
    const inputText = messages.map((m) => m.content).join("\n");
    const estInput = estimateTokens(inputText);

    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/run/${this.model}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messages,
          max_tokens: maxTokens,
          temperature: req.temperature ?? 0.2,
          stream: false
        })
      }
    );
    if (!res.ok) {
      throw new Error(`Cloudflare LLM HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      success: boolean;
      result?: {
        response?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
    };
    if (!json.success) throw new Error("Cloudflare LLM failed");
    const text = json.result?.response ?? json.result?.choices?.[0]?.message?.content ?? "";
    yield { delta: text };
    yield {
      done: true,
      usage: {
        input_tokens: json.result?.usage?.prompt_tokens ?? estInput,
        output_tokens: json.result?.usage?.completion_tokens ?? estimateTokens(text),
        reasoning_tokens: 0
      }
    };
  }
}
