import { getConfig, type RerankerThresholds } from "./config";
import type { BBox, RetrievedSource } from "./schemas";
import { estimateTokens, tokenizeWords } from "./text";

export interface CandidateChunk {
  chunk_id: string;
  doc_id: string;
  doc_title: string;
  doc_hash: string;
  workspace_ids: string[];
  kind: "chunk" | "summary" | "entity" | "relation";
  text: string;
  contextual_text: string;
  token_count: number;
  heading_path: string[];
  page?: number | null;
  bbox?: BBox | null;
  prev_id: string | null;
  next_id: string | null;
  keywords: string[];
  entities: string[];
  dense_vector?: number[];
  dense_score?: number;
  sparse_score?: number;
  rrf_score?: number;
  rerank_score?: number | null;
  match_type?: "retrieved" | "neighbor";
  expanded_from_id?: string;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function rrfFuse(
  denseRanked: CandidateChunk[],
  sparseRanked: CandidateChunk[],
  options?: {
    k?: number;
    keep?: number;
    entityBoost?: number;
    queryEntities?: string[];
  }
): CandidateChunk[] {
  const limits = getConfig().limits.retrieval;
  const k = options?.k ?? limits.rrf_k;
  const keep = options?.keep ?? limits.rrf_keep;
  const entityBoost = options?.entityBoost ?? limits.entity_boost;
  const queryEntLower = new Set((options?.queryEntities ?? []).map((e) => e.toLowerCase()));

  const map = new Map<string, CandidateChunk>();

  denseRanked.forEach((item, rank) => {
    const existing = map.get(item.chunk_id) ?? { ...item };
    existing.dense_score = item.dense_score ?? existing.dense_score ?? 0;
    existing.rrf_score = (existing.rrf_score ?? 0) + 1 / (k + rank + 1);
    map.set(item.chunk_id, existing);
  });

  sparseRanked.forEach((item, rank) => {
    const existing = map.get(item.chunk_id) ?? { ...item };
    existing.sparse_score = item.sparse_score ?? existing.sparse_score ?? 0;
    existing.rrf_score = (existing.rrf_score ?? 0) + 1 / (k + rank + 1);
    map.set(item.chunk_id, existing);
  });

  const fused = [...map.values()].map((item) => {
    let score = item.rrf_score ?? 0;
    if (queryEntLower.size > 0) {
      const hasMatch =
        item.entities.some((e) => queryEntLower.has(e.toLowerCase())) ||
        item.keywords.some((kw) => queryEntLower.has(kw.toLowerCase()));
      if (hasMatch) {
        score *= 1 + entityBoost;
      }
    }
    return { ...item, rrf_score: score };
  });

  return fused
    .sort((a, b) => (b.rrf_score ?? 0) - (a.rrf_score ?? 0))
    .slice(0, keep);
}

export function mmrSelect(
  candidates: CandidateChunk[],
  queryVec: number[],
  lambda: number = getConfig().limits.retrieval.mmr_lambda,
  keep: number = getConfig().limits.retrieval.mmr_keep
): CandidateChunk[] {
  if (candidates.length <= keep) return candidates;
  const remaining = [...candidates];
  const selected: CandidateChunk[] = [];

  const maxRrf = Math.max(...candidates.map((c) => c.rrf_score ?? 0), 1e-6);

  while (selected.length < keep && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i]!;
      const rel = cand.dense_vector?.length && queryVec.length
        ? Math.max(cand.dense_score ?? 0, cosineSimilarity(cand.dense_vector, queryVec))
        : (cand.rrf_score ?? 0) / maxRrf;

      let maxSim = 0;
      for (const s of selected) {
        if (cand.dense_vector?.length && s.dense_vector?.length) {
          maxSim = Math.max(maxSim, cosineSimilarity(cand.dense_vector, s.dense_vector));
        } else if (cand.doc_id === s.doc_id && cand.chunk_id === s.prev_id) {
          maxSim = Math.max(maxSim, 0.5);
        }
      }

      const mmr = lambda * rel - (1 - lambda) * maxSim;
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIdx = i;
      }
    }

    selected.push(remaining.splice(bestIdx, 1)[0]!);
  }

  return selected;
}

export function clampThresholds(
  requestedRefuseBelow: number | undefined,
  base: RerankerThresholds
): { refuse_below: number; confident_above: number; verify_weak_below: number } {
  const refuse =
    requestedRefuseBelow === undefined
      ? base.refuse_below
      : Math.min(0.8, Math.max(0.05, Number(requestedRefuseBelow.toFixed(4))));
  const confident = Math.min(
    0.9,
    Math.max(base.confident_above, Number((refuse + 0.1).toFixed(4)))
  );
  return {
    refuse_below: refuse,
    confident_above: confident,
    verify_weak_below: base.verify_weak_below
  };
}

export type GateDecision = "proceed" | "retry" | "refuse" | "passages_only";

export function evaluateGate(params: {
  topScore: number;
  thresholds: { refuse_below: number; confident_above: number };
  unreranked: boolean;
  denseRefuseBelow: number;
  bm25Only: boolean;
  alreadyRetried?: boolean;
}): GateDecision {
  if (params.bm25Only) return "passages_only";
  if (params.unreranked) {
    return params.topScore < params.denseRefuseBelow ? "refuse" : "proceed";
  }
  if (params.topScore < params.thresholds.refuse_below) {
    return "refuse";
  }
  if (params.topScore < params.thresholds.confident_above && !params.alreadyRetried) {
    return "retry";
  }
  return "proceed";
}

export function expandNeighbors(
  topChunks: CandidateChunk[],
  neighborLookup: Map<string, CandidateChunk>,
  maxContextTokens: number = getConfig().limits.payload_bounds.max_context_tokens,
  expandTopK: number = getConfig().limits.retrieval.neighbor_expand_top_k
): CandidateChunk[] {
  const result: CandidateChunk[] = [];
  const seen = new Set<string>();
  let usedTokens = 0;

  const tryAdd = (
    c: CandidateChunk | undefined,
    matchType: "retrieved" | "neighbor",
    expandedFromId?: string
  ) => {
    if (!c || seen.has(c.chunk_id)) return false;
    const tok = c.token_count || estimateTokens(c.text);
    if (usedTokens + tok > maxContextTokens && result.length > 0) return false;
    seen.add(c.chunk_id);
    result.push({
      ...c,
      match_type: c.match_type ?? matchType,
      expanded_from_id: c.expanded_from_id ?? expandedFromId
    });
    usedTokens += tok;
    return true;
  };

  topChunks.forEach((chunk, idx) => {
    tryAdd(chunk, "retrieved");
    if (idx < expandTopK) {
      if (chunk.prev_id) tryAdd(neighborLookup.get(chunk.prev_id), "neighbor", chunk.chunk_id);
      if (chunk.next_id) tryAdd(neighborLookup.get(chunk.next_id), "neighbor", chunk.chunk_id);
    }
  });

  return result;
}

export function findBestSpan(text: string, query: string): { start: number; end: number } {
  const qWords = new Set(tokenizeWords(query));
  if (qWords.size === 0 || !text) {
    return { start: 0, end: Math.min(text.length, 160) };
  }

  const sentences = text.split(/(?<=[.!?])\s+/);
  let bestOffset = 0;
  let bestLen = Math.min(text.length, 160);
  let bestScore = -1;
  let offset = 0;

  for (const s of sentences) {
    const idx = text.indexOf(s, offset);
    const start = idx >= 0 ? idx : offset;
    const words = tokenizeWords(s);
    const hits = words.filter((w) => qWords.has(w)).length;
    const score = words.length > 0 ? hits / Math.sqrt(words.length) : 0;
    if (score > bestScore) {
      bestScore = score;
      bestOffset = start;
      bestLen = s.length;
    }
    offset = start + s.length;
  }

  return { start: bestOffset, end: Math.min(text.length, bestOffset + bestLen) };
}

export function toRetrievedSources(
  chunks: CandidateChunk[],
  query: string,
  pinnedIds: Set<string> = new Set()
): RetrievedSource[] {
  const indexByChunkId = new Map<string, number>();
  chunks.forEach((c, idx) => indexByChunkId.set(c.chunk_id, idx + 1));

  return chunks.map((c, idx) => {
    const span = findBestSpan(c.text, query);
    const matchType = c.match_type ?? "retrieved";
    const expandedFrom = c.expanded_from_id
      ? indexByChunkId.get(c.expanded_from_id)
      : undefined;
    const score = c.rerank_score ?? c.dense_score ?? c.rrf_score ?? 0;
    const whyParts: string[] = [];

    if (matchType === "neighbor") {
      whyParts.push(expandedFrom ? `Expanded from [${expandedFrom}]` : "Context neighbor");
    } else {
      if (pinnedIds.has(c.chunk_id) || pinnedIds.has(c.doc_id)) whyParts.push("pinned");
      if (c.rerank_score !== undefined && c.rerank_score !== null) {
        whyParts.push(`rerank=${c.rerank_score.toFixed(2)}`);
      }
      if (c.dense_score !== undefined && c.dense_score > 0) {
        whyParts.push(`dense=${c.dense_score.toFixed(2)}`);
      }
      if (c.sparse_score !== undefined && c.sparse_score > 0) {
        whyParts.push(`bm25=${c.sparse_score.toFixed(2)}`);
      }
    }

    return {
      index: idx + 1,
      chunk_id: c.chunk_id,
      doc_id: c.doc_id,
      doc_title: c.doc_title,
      text: c.text,
      heading_path: c.heading_path,
      page: c.page ?? null,
      bbox: c.bbox ?? null,
      score,
      dense_score: c.dense_score ?? 0,
      sparse_score: c.sparse_score ?? 0,
      rrf_score: c.rrf_score ?? 0,
      rerank_score: c.rerank_score ?? null,
      highlight_start: span.start,
      highlight_end: span.end,
      match_type: matchType,
      expanded_from: expandedFrom,
      pinned: pinnedIds.has(c.chunk_id) || pinnedIds.has(c.doc_id),
      why: whyParts.join(", ") || (matchType === "neighbor" ? "Context neighbor" : "retrieved")
    };
  });
}
