import { estimateTokens } from "@inkwell/core";
import type { RerankClient } from "../types";

export class JinaRerankClient implements RerankClient {
  readonly id = "jina" as const;
  readonly model: string;

  constructor(
    private apiKey: string,
    model = "jina-reranker-v3.5"
  ) {
    this.model = model;
  }

  async rerank(
    query: string,
    documents: string[]
  ): Promise<{ scores: number[]; inputTokens: number; neuronsUsed: number }> {
    const res = await fetch("https://api.jina.ai/v1/rerank", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        query,
        documents,
        top_n: documents.length
      })
    });
    if (!res.ok) throw new Error(`Jina HTTP ${res.status}`);
    const json = (await res.json()) as {
      results: Array<{ index: number; relevance_score: number }>;
      usage?: { total_tokens?: number };
    };
    const scores = new Array<number>(documents.length).fill(0);
    for (const r of json.results ?? []) {
      if (r.index >= 0 && r.index < scores.length) scores[r.index] = r.relevance_score;
    }
    const inputTokens =
      json.usage?.total_tokens ??
      estimateTokens(query) + documents.reduce((a, d) => a + estimateTokens(d), 0);
    return { scores, inputTokens, neuronsUsed: 0 };
  }
}

export class CohereRerankClient implements RerankClient {
  readonly id = "cohere" as const;
  readonly model = "rerank-v3.5";

  constructor(private apiKey: string) {}

  async rerank(
    query: string,
    documents: string[]
  ): Promise<{ scores: number[]; inputTokens: number; neuronsUsed: number }> {
    const res = await fetch("https://api.cohere.com/v2/rerank", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        query,
        documents,
        top_n: documents.length
      })
    });
    if (!res.ok) throw new Error(`Cohere HTTP ${res.status}`);
    const json = (await res.json()) as {
      results: Array<{ index: number; relevance_score: number }>;
    };
    const scores = new Array<number>(documents.length).fill(0);
    for (const r of json.results ?? []) {
      if (r.index >= 0 && r.index < scores.length) scores[r.index] = r.relevance_score;
    }
    const inputTokens =
      estimateTokens(query) + documents.reduce((a, d) => a + estimateTokens(d), 0);
    return { scores, inputTokens, neuronsUsed: 0 };
  }
}
