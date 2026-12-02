import {
  cosineSimilarity,
  sparseDotScore,
  type CandidateChunk,
  type SparseVector,
  type TemplateId
} from "@inkwell/core";
import type { VectorPoint, VectorStore } from "../types";

function toCandidate(p: VectorPoint, overrides?: Partial<CandidateChunk>): CandidateChunk {
  return {
    chunk_id: p.id,
    doc_id: p.payload.doc_id,
    doc_title: p.payload.doc_title,
    doc_hash: p.payload.doc_hash,
    workspace_ids: p.payload.workspace_ids,
    kind: p.payload.kind,
    text: p.payload.text,
    contextual_text: p.payload.contextual_text,
    token_count: p.payload.token_count,
    heading_path: p.payload.heading_path,
    page: p.payload.page ?? null,
    bbox: p.payload.bbox ?? null,
    prev_id: p.payload.prev_id,
    next_id: p.payload.next_id,
    keywords: p.payload.keywords,
    entities: p.payload.entities,
    dense_vector: p.dense_vector,
    ...overrides
  };
}

export class MemoryVectorStore implements VectorStore {
  private points = new Map<string, VectorPoint>();

  async ensureCollection(): Promise<void> {
    // No-op in memory
  }

  async upsertPoints(points: VectorPoint[]): Promise<void> {
    for (const p of points) {
      this.points.set(`${p.payload.session_id}:${p.id}`, structuredClone(p));
    }
  }

  private filterSession(
    sessionId: string,
    opts?: {
      workspaceId?: string;
      docIds?: string[];
      templates?: TemplateId[];
      kind?: string;
    }
  ): VectorPoint[] {
    const out: VectorPoint[] = [];
    for (const p of this.points.values()) {
      if (p.payload.session_id !== sessionId) continue;
      if (opts?.kind && p.payload.kind !== opts.kind) continue;
      if (opts?.workspaceId && !p.payload.workspace_ids.includes(opts.workspaceId)) continue;
      if (opts?.docIds?.length && !opts.docIds.includes(p.payload.doc_id)) continue;
      if (opts?.templates?.length && !opts.templates.includes(p.payload.template)) continue;
      out.push(p);
    }
    return out;
  }

  async searchHybrid(params: {
    sessionId: string;
    workspaceId: string;
    denseVector: number[];
    sparseVector: SparseVector;
    denseTopK: number;
    sparseTopK: number;
    docIds?: string[];
    templates?: TemplateId[];
    kind?: "chunk" | "summary" | "entity" | "relation";
  }): Promise<{ dense: CandidateChunk[]; sparse: CandidateChunk[] }> {
    const candidates = this.filterSession(params.sessionId, {
      workspaceId: params.workspaceId,
      docIds: params.docIds,
      templates: params.templates,
      kind: params.kind ?? "chunk"
    });

    const dense = candidates
      .map((p) => {
        const dense_score = cosineSimilarity(p.dense_vector, params.denseVector);
        return toCandidate(p, { dense_score });
      })
      .sort((a, b) => (b.dense_score ?? 0) - (a.dense_score ?? 0))
      .slice(0, params.denseTopK);

    const sparse = candidates
      .map((p) => {
        const sparse_score = sparseDotScore(p.sparse_vector, params.sparseVector);
        return toCandidate(p, { sparse_score });
      })
      .filter((c) => (c.sparse_score ?? 0) > 0)
      .sort((a, b) => (b.sparse_score ?? 0) - (a.sparse_score ?? 0))
      .slice(0, params.sparseTopK);

    return { dense, sparse };
  }

  async searchSparseOnly(params: {
    sessionId: string;
    workspaceId: string;
    sparseVector: SparseVector;
    topK: number;
    docIds?: string[];
  }): Promise<CandidateChunk[]> {
    const candidates = this.filterSession(params.sessionId, {
      workspaceId: params.workspaceId,
      docIds: params.docIds,
      kind: "chunk"
    });
    return candidates
      .map((p) => toCandidate(p, { sparse_score: sparseDotScore(p.sparse_vector, params.sparseVector) }))
      .filter((c) => (c.sparse_score ?? 0) > 0)
      .sort((a, b) => (b.sparse_score ?? 0) - (a.sparse_score ?? 0))
      .slice(0, params.topK);
  }

  async getChunksByIds(sessionId: string, chunkIds: string[]): Promise<CandidateChunk[]> {
    const out: CandidateChunk[] = [];
    for (const id of chunkIds) {
      const p = this.points.get(`${sessionId}:${id}`);
      if (p) out.push(toCandidate(p));
    }
    return out;
  }

  async listSessionChunks(
    sessionId: string,
    filters?: { workspaceId?: string; docId?: string; kind?: string }
  ): Promise<CandidateChunk[]> {
    return this.filterSession(sessionId, {
      workspaceId: filters?.workspaceId,
      docIds: filters?.docId ? [filters.docId] : undefined,
      kind: filters?.kind
    })
      .sort((a, b) => a.payload.chunk_index - b.payload.chunk_index)
      .map((p) => toCandidate(p));
  }

  async findByDocHash(sessionId: string, docHash: string): Promise<CandidateChunk[]> {
    const out: CandidateChunk[] = [];
    for (const p of this.points.values()) {
      if (p.payload.session_id === sessionId && p.payload.doc_hash === docHash) {
        out.push(toCandidate(p));
      }
    }
    return out;
  }

  async attachDocToWorkspace(
    sessionId: string,
    docIdOrHash: string,
    workspaceId: string
  ): Promise<{ docId: string | null; updated: number }> {
    let updated = 0;
    let resolvedDocId: string | null = null;
    for (const p of this.points.values()) {
      if (
        p.payload.session_id === sessionId &&
        (p.payload.doc_id === docIdOrHash || p.payload.doc_hash === docIdOrHash)
      ) {
        resolvedDocId = p.payload.doc_id;
        if (!p.payload.workspace_ids.includes(workspaceId)) {
          p.payload.workspace_ids.push(workspaceId);
          updated++;
        }
      }
    }
    return { docId: resolvedDocId, updated };
  }

  async detachDocFromWorkspace(
    sessionId: string,
    docId: string,
    workspaceId: string
  ): Promise<{ detached: number; deleted: number }> {
    let detached = 0;
    let deleted = 0;
    for (const [key, p] of this.points.entries()) {
      if (p.payload.session_id === sessionId && p.payload.doc_id === docId) {
        const before = p.payload.workspace_ids.length;
        p.payload.workspace_ids = p.payload.workspace_ids.filter((w) => w !== workspaceId);
        if (p.payload.workspace_ids.length < before) detached++;
        if (p.payload.workspace_ids.length === 0) {
          this.points.delete(key);
          deleted++;
        }
      }
    }
    return { detached, deleted };
  }

  async updateChunkText(
    sessionId: string,
    chunkId: string,
    patch: {
      text: string;
      contextual_text: string;
      token_count: number;
      dense_vector: number[];
      sparse_vector: SparseVector;
    }
  ): Promise<boolean> {
    const p = this.points.get(`${sessionId}:${chunkId}`);
    if (!p) return false;
    p.payload.text = patch.text;
    p.payload.contextual_text = patch.contextual_text;
    p.payload.token_count = patch.token_count;
    p.dense_vector = patch.dense_vector;
    p.sparse_vector = patch.sparse_vector;
    return true;
  }

  async deletePoints(
    sessionId: string,
    opts?: { docId?: string; chunkId?: string }
  ): Promise<number> {
    let deleted = 0;
    for (const [key, p] of this.points.entries()) {
      if (p.payload.session_id !== sessionId) continue;
      if (opts?.docId && p.payload.doc_id !== opts.docId) continue;
      if (opts?.chunkId && p.id !== opts.chunkId) continue;
      this.points.delete(key);
      deleted++;
    }
    return deleted;
  }

  async heartbeat(): Promise<{ ok: boolean; latency_ms: number }> {
    const t0 = Date.now();
    const key = "__system:_heartbeat";
    this.points.set(key, {
      id: "_heartbeat",
      dense_vector: new Array(4).fill(0.5),
      sparse_vector: { indices: [1], values: [1] },
      payload: {
        session_id: "__system",
        workspace_ids: [],
        doc_id: "_heartbeat",
        doc_title: "_heartbeat",
        doc_hash: "0".repeat(64),
        kind: "chunk",
        template: "plain",
        chunk_index: 0,
        text: "heartbeat",
        contextual_text: "heartbeat",
        token_count: 1,
        heading_path: [],
        prev_id: null,
        next_id: null,
        keywords: [],
        entities: []
      }
    });
    const ok = this.points.has(key);
    this.points.delete(key);
    return { ok, latency_ms: Date.now() - t0 };
  }
}

export class QdrantVectorStore implements VectorStore {
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private collection = "inkwell_v1"
  ) {}

  private async req<T = unknown>(
    path: string,
    init: RequestInit = {}
  ): Promise<T> {
    const url = `${this.baseUrl.replace(/\/$/, "")}${path}`;
    const res = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(this.apiKey ? { "api-key": this.apiKey } : {}),
        ...(init.headers ?? {})
      }
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`Qdrant ${res.status}: ${msg.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  private qdrantPointId(sessionId: string, chunkId: string): string {
    // Deterministic UUID-like v4 hex from sessionId:chunkId
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const str = `${sessionId}:${chunkId}`;
    for (let i = 0; i < str.length; i++) {
      h1 = Math.imul(h1 ^ str.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ str.charCodeAt(i), 0x85ebca6b) >>> 0;
    }
    const hex = `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  async ensureCollection(): Promise<void> {
    try {
      await this.req(`/collections/${this.collection}`);
      return;
    } catch {
      // Create collection
    }
    await this.req(`/collections/${this.collection}`, {
      method: "PUT",
      body: JSON.stringify({
        vectors: {
          dense: {
            size: 1024,
            distance: "Cosine",
            on_disk: true,
            quantization_config: {
              scalar: { type: "int8", always_ram: true }
            }
          }
        },
        sparse_vectors: {
          bm25: { modifier: "idf" }
        }
      })
    });
    for (const field of ["session_id", "workspace_ids", "kind", "doc_id", "doc_hash", "chunk_id"]) {
      await this.req(`/collections/${this.collection}/index`, {
        method: "PUT",
        body: JSON.stringify({ field_name: field, field_schema: "keyword" })
      });
    }
  }

  async upsertPoints(points: VectorPoint[]): Promise<void> {
    if (points.length === 0) return;
    await this.req(`/collections/${this.collection}/points?wait=true`, {
      method: "PUT",
      body: JSON.stringify({
        points: points.map((p) => ({
          id: this.qdrantPointId(p.payload.session_id, p.id),
          vector: {
            dense: p.dense_vector,
            bm25: p.sparse_vector
          },
          payload: { ...p.payload, chunk_id: p.id }
        }))
      })
    });
  }

  private buildFilter(
    sessionId: string,
    opts?: { workspaceId?: string; docIds?: string[]; templates?: TemplateId[]; kind?: string }
  ) {
    const must: Array<Record<string, unknown>> = [{ key: "session_id", match: { value: sessionId } }];
    if (opts?.kind) must.push({ key: "kind", match: { value: opts.kind } });
    if (opts?.workspaceId) must.push({ key: "workspace_ids", match: { value: opts.workspaceId } });
    if (opts?.docIds?.length) must.push({ key: "doc_id", match: { any: opts.docIds } });
    if (opts?.templates?.length) must.push({ key: "template", match: { any: opts.templates } });
    return { must };
  }

  private mapHit(hit: { score: number; payload: Record<string, unknown>; vector?: Record<string, unknown> }, kind: "dense" | "sparse"): CandidateChunk {
    const p = hit.payload;
    return {
      chunk_id: String(p.chunk_id ?? ""),
      doc_id: String(p.doc_id ?? ""),
      doc_title: String(p.doc_title ?? ""),
      doc_hash: String(p.doc_hash ?? ""),
      workspace_ids: (p.workspace_ids as string[]) ?? [],
      kind: (p.kind as CandidateChunk["kind"]) ?? "chunk",
      text: String(p.text ?? ""),
      contextual_text: String(p.contextual_text ?? ""),
      token_count: Number(p.token_count ?? 0),
      heading_path: (p.heading_path as string[]) ?? [],
      page: (p.page as number | null) ?? null,
      bbox: (p.bbox as CandidateChunk["bbox"]) ?? null,
      prev_id: (p.prev_id as string | null) ?? null,
      next_id: (p.next_id as string | null) ?? null,
      keywords: (p.keywords as string[]) ?? [],
      entities: (p.entities as string[]) ?? [],
      dense_vector: (hit.vector?.dense as number[]) ?? undefined,
      ...(kind === "dense" ? { dense_score: hit.score } : { sparse_score: hit.score })
    };
  }

  async searchHybrid(params: {
    sessionId: string;
    workspaceId: string;
    denseVector: number[];
    sparseVector: SparseVector;
    denseTopK: number;
    sparseTopK: number;
    docIds?: string[];
    templates?: TemplateId[];
    kind?: "chunk" | "summary" | "entity" | "relation";
  }): Promise<{ dense: CandidateChunk[]; sparse: CandidateChunk[] }> {
    const filter = this.buildFilter(params.sessionId, {
      workspaceId: params.workspaceId,
      docIds: params.docIds,
      templates: params.templates,
      kind: params.kind ?? "chunk"
    });
    const res = await this.req<{
      result: Array<{
        points?: Array<{ score: number; payload: Record<string, unknown>; vector?: Record<string, unknown> }>;
        result?: Array<{ score: number; payload: Record<string, unknown>; vector?: Record<string, unknown> }>;
      }>;
    }>(`/collections/${this.collection}/points/query/batch`, {
      method: "POST",
      body: JSON.stringify({
        searches: [
          {
            query: params.denseVector,
            using: "dense",
            filter,
            limit: params.denseTopK,
            with_payload: true,
            with_vector: true
          },
          {
            query: params.sparseVector,
            using: "bm25",
            filter,
            limit: params.sparseTopK,
            with_payload: true
          }
        ]
      })
    });
    const denseHits = res.result[0]?.points ?? res.result[0]?.result ?? [];
    const sparseHits = res.result[1]?.points ?? res.result[1]?.result ?? [];
    return {
      dense: denseHits.map((h) => this.mapHit(h, "dense")),
      sparse: sparseHits.map((h) => this.mapHit(h, "sparse"))
    };
  }

  async searchSparseOnly(params: {
    sessionId: string;
    workspaceId: string;
    sparseVector: SparseVector;
    topK: number;
    docIds?: string[];
  }): Promise<CandidateChunk[]> {
    const filter = this.buildFilter(params.sessionId, {
      workspaceId: params.workspaceId,
      docIds: params.docIds,
      kind: "chunk"
    });
    const res = await this.req<{
      result: { points: Array<{ score: number; payload: Record<string, unknown> }> };
    }>(`/collections/${this.collection}/points/query`, {
      method: "POST",
      body: JSON.stringify({
        query: params.sparseVector,
        using: "bm25",
        filter,
        limit: params.topK,
        with_payload: true
      })
    });
    return (res.result.points ?? []).map((h) => this.mapHit(h, "sparse"));
  }

  async getChunksByIds(sessionId: string, chunkIds: string[]): Promise<CandidateChunk[]> {
    if (chunkIds.length === 0) return [];
    const res = await this.req<{
      result: { points: Array<{ payload: Record<string, unknown> }> };
    }>(`/collections/${this.collection}/points/scroll`, {
      method: "POST",
      body: JSON.stringify({
        filter: {
          must: [
            { key: "session_id", match: { value: sessionId } },
            { key: "chunk_id", match: { any: chunkIds } }
          ]
        },
        limit: chunkIds.length,
        with_payload: true
      })
    });
    return (res.result.points ?? []).map((p) => this.mapHit({ score: 0, payload: p.payload }, "dense"));
  }

  async listSessionChunks(
    sessionId: string,
    filters?: { workspaceId?: string; docId?: string; kind?: string }
  ): Promise<CandidateChunk[]> {
    const res = await this.req<{
      result: { points: Array<{ payload: Record<string, unknown> }> };
    }>(`/collections/${this.collection}/points/scroll`, {
      method: "POST",
      body: JSON.stringify({
        filter: this.buildFilter(sessionId, {
          workspaceId: filters?.workspaceId,
          docIds: filters?.docId ? [filters.docId] : undefined,
          kind: filters?.kind
        }),
        limit: 1000,
        with_payload: true
      })
    });
    return (res.result.points ?? [])
      .map((p) => this.mapHit({ score: 0, payload: p.payload }, "dense"))
      .sort((a, b) => a.chunk_id.localeCompare(b.chunk_id));
  }

  async findByDocHash(sessionId: string, docHash: string): Promise<CandidateChunk[]> {
    const res = await this.req<{
      result: { points: Array<{ payload: Record<string, unknown> }> };
    }>(`/collections/${this.collection}/points/scroll`, {
      method: "POST",
      body: JSON.stringify({
        filter: {
          must: [
            { key: "session_id", match: { value: sessionId } },
            { key: "doc_hash", match: { value: docHash } }
          ]
        },
        limit: 1000,
        with_payload: true
      })
    });
    return (res.result.points ?? []).map((p) => this.mapHit({ score: 0, payload: p.payload }, "dense"));
  }

  async attachDocToWorkspace(
    sessionId: string,
    docIdOrHash: string,
    workspaceId: string
  ): Promise<{ docId: string | null; updated: number }> {
    const byHash = await this.findByDocHash(sessionId, docIdOrHash);
    const chunks =
      byHash.length > 0
        ? byHash
        : await this.listSessionChunks(sessionId, { docId: docIdOrHash });
    if (chunks.length === 0) return { docId: null, updated: 0 };

    const docId = chunks[0]!.doc_id;
    let updated = 0;
    for (const c of chunks) {
      if (!c.workspace_ids.includes(workspaceId)) {
        const nextWs = [...c.workspace_ids, workspaceId];
        await this.req(`/collections/${this.collection}/points/payload`, {
          method: "POST",
          body: JSON.stringify({
            payload: { workspace_ids: nextWs },
            points: [this.qdrantPointId(sessionId, c.chunk_id)]
          })
        });
        updated++;
      }
    }
    return { docId, updated };
  }

  async detachDocFromWorkspace(
    sessionId: string,
    docId: string,
    workspaceId: string
  ): Promise<{ detached: number; deleted: number }> {
    const chunks = await this.listSessionChunks(sessionId, { docId });
    let detached = 0;
    const toDelete: string[] = [];
    for (const c of chunks) {
      const nextWs = c.workspace_ids.filter((w) => w !== workspaceId);
      if (nextWs.length < c.workspace_ids.length) detached++;
      if (nextWs.length === 0) {
        toDelete.push(this.qdrantPointId(sessionId, c.chunk_id));
      } else {
        await this.req(`/collections/${this.collection}/points/payload`, {
          method: "POST",
          body: JSON.stringify({
            payload: { workspace_ids: nextWs },
            points: [this.qdrantPointId(sessionId, c.chunk_id)]
          })
        });
      }
    }
    if (toDelete.length > 0) {
      await this.req(`/collections/${this.collection}/points/delete`, {
        method: "POST",
        body: JSON.stringify({ points: toDelete })
      });
    }
    return { detached, deleted: toDelete.length };
  }

  async updateChunkText(
    sessionId: string,
    chunkId: string,
    patch: {
      text: string;
      contextual_text: string;
      token_count: number;
      dense_vector: number[];
      sparse_vector: SparseVector;
    }
  ): Promise<boolean> {
    const ptId = this.qdrantPointId(sessionId, chunkId);
    await this.req(`/collections/${this.collection}/points/vectors`, {
      method: "PUT",
      body: JSON.stringify({
        points: [{ id: ptId, vector: { dense: patch.dense_vector, bm25: patch.sparse_vector } }]
      })
    });
    await this.req(`/collections/${this.collection}/points/payload`, {
      method: "POST",
      body: JSON.stringify({
        payload: {
          text: patch.text,
          contextual_text: patch.contextual_text,
          token_count: patch.token_count
        },
        points: [ptId]
      })
    });
    return true;
  }

  async deletePoints(
    sessionId: string,
    opts?: { docId?: string; chunkId?: string }
  ): Promise<number> {
    const must: Array<Record<string, unknown>> = [{ key: "session_id", match: { value: sessionId } }];
    if (opts?.docId) must.push({ key: "doc_id", match: { value: opts.docId } });
    if (opts?.chunkId) must.push({ key: "chunk_id", match: { value: opts.chunkId } });
    await this.req(`/collections/${this.collection}/points/delete?wait=true`, {
      method: "POST",
      body: JSON.stringify({ filter: { must } })
    });
    return 1;
  }

  async heartbeat(): Promise<{ ok: boolean; latency_ms: number }> {
    const t0 = Date.now();
    const ptId = this.qdrantPointId("__system", "_heartbeat");
    await this.req(`/collections/${this.collection}/points?wait=true`, {
      method: "PUT",
      body: JSON.stringify({
        points: [
          {
            id: ptId,
            vector: {
              dense: new Array(1024).fill(0.01),
              bm25: { indices: [1], values: [1] }
            },
            payload: { session_id: "__system", kind: "chunk", chunk_id: "_heartbeat" }
          }
        ]
      })
    });
    await this.req(`/collections/${this.collection}/points/${ptId}`);
    await this.req(`/collections/${this.collection}/points/delete?wait=true`, {
      method: "POST",
      body: JSON.stringify({ points: [ptId] })
    });
    return { ok: true, latency_ms: Date.now() - t0 };
  }
}
