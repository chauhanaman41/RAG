import type {
  BBox,
  CandidateChunk,
  ChatTurn,
  ModeId,
  SparseVector,
  TemplateId
} from "@inkwell/core";

export interface WorkspaceMeta {
  id: string;
  name: string;
  mode: "ask" | "chat";
  instructions: string;
  doc_ids: string[];
  created_at: string;
  updated_at: string;
}

export interface DocumentMeta {
  id: string;
  doc_id: string;
  title: string;
  doc_title: string;
  doc_hash: string;
  template?: TemplateId;
  chunk_count?: number;
  total_tokens?: number;
  page_count: number | null;
  char_count: number;
  workspace_ids: string[];
  status?: "indexing" | "ready" | "partial";
  created_at: string;
}

export interface StoredDocumentContent {
  id: string;
  title: string;
  doc_hash: string;
  page_count: number | null;
  char_count: number;
  text: string;
  pages: Record<string, string>;
  created_at: string;
}

export interface SessionMeta {
  session_id: string;
  created_at: string;
  last_active_at: string;
  workspaces: WorkspaceMeta[];
  documents: DocumentMeta[];
  chunk_version: number;
}

export interface ReserveResult {
  ok: boolean;
  value: number;
  remaining: number;
}

export interface StateStore {
  reserve(
    key: string,
    worstCase: number,
    ceiling: number,
    ttlSeconds?: number
  ): Promise<ReserveResult>;
  refund(key: string, unused: number): Promise<number>;
  getInt(key: string): Promise<number>;
  incrBy(key: string, delta: number, ttlSeconds?: number): Promise<number>;
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
  delByPrefix(prefix: string): Promise<number>;
  checkSlidingWindow(
    key: string,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; count: number }>;
  recordRollingTokens(
    key: string,
    tokens: number,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; total: number }>;
  touchSession(
    sessionId: string,
    ttlDays: number,
    debounceSeconds: number
  ): Promise<boolean>;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  saveSessionMeta(meta: SessionMeta): Promise<void>;
  deleteSessionMeta(sessionId: string): Promise<void>;
  saveDocumentContent(sessionId: string, doc: StoredDocumentContent, ttlDays?: number): Promise<void>;
  getDocumentContent(sessionId: string, docId: string): Promise<StoredDocumentContent | null>;
  deleteDocumentContent(sessionId: string, docId: string): Promise<void>;
  listSessionIds(): Promise<string[]>;
}

export interface VectorPoint {
  id: string;
  dense_vector: number[];
  sparse_vector: SparseVector;
  payload: {
    session_id: string;
    workspace_ids: string[];
    doc_id: string;
    doc_title: string;
    doc_hash: string;
    kind: "chunk" | "summary" | "entity" | "relation";
    template: TemplateId;
    chunk_index: number;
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
  };
}

export interface VectorStore {
  ensureCollection(): Promise<void>;
  upsertPoints(points: VectorPoint[]): Promise<void>;
  searchHybrid(params: {
    sessionId: string;
    workspaceId: string;
    denseVector: number[];
    sparseVector: SparseVector;
    denseTopK: number;
    sparseTopK: number;
    docIds?: string[];
    templates?: TemplateId[];
    kind?: "chunk" | "summary" | "entity" | "relation";
  }): Promise<{ dense: CandidateChunk[]; sparse: CandidateChunk[] }>;
  searchSparseOnly(params: {
    sessionId: string;
    workspaceId: string;
    sparseVector: SparseVector;
    topK: number;
    docIds?: string[];
  }): Promise<CandidateChunk[]>;
  getChunksByIds(sessionId: string, chunkIds: string[]): Promise<CandidateChunk[]>;
  listSessionChunks(
    sessionId: string,
    filters?: { workspaceId?: string; docId?: string; kind?: string }
  ): Promise<CandidateChunk[]>;
  findByDocHash(sessionId: string, docHash: string): Promise<CandidateChunk[]>;
  attachDocToWorkspace(
    sessionId: string,
    docIdOrHash: string,
    workspaceId: string
  ): Promise<{ docId: string | null; updated: number }>;
  detachDocFromWorkspace(
    sessionId: string,
    docId: string,
    workspaceId: string
  ): Promise<{ detached: number; deleted: number }>;
  updateChunkText(
    sessionId: string,
    chunkId: string,
    patch: {
      text: string;
      contextual_text: string;
      token_count: number;
      dense_vector: number[];
      sparse_vector: SparseVector;
    }
  ): Promise<boolean>;
  deletePoints(sessionId: string, opts?: { docId?: string; chunkId?: string }): Promise<number>;
  heartbeat(): Promise<{ ok: boolean; latency_ms: number }>;
}

export interface EmbeddingClient {
  readonly id: string;
  readonly model: string;
  readonly isLocalFallback: boolean;
  embed(texts: string[]): Promise<{
    vectors: number[][];
    inputTokens: number;
    neuronsUsed: number;
  }>;
}

export interface RerankClient {
  readonly id: "cloudflare" | "jina" | "cohere" | "local";
  readonly model: string;
  rerank(
    query: string,
    documents: string[]
  ): Promise<{
    scores: number[];
    inputTokens: number;
    neuronsUsed: number;
  }>;
}

export interface LLMChatRequest {
  system: string;
  messages: ChatTurn[];
  maxTokens: number;
  temperature?: number;
  jsonMode?: boolean;
}

export interface LLMStreamChunk {
  delta?: string;
  done?: boolean;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    reasoning_tokens: number;
  };
}

export interface LLMClient {
  readonly id: "gemini" | "groq" | "cloudflare";
  readonly model: string;
  readonly supportsMode: (mode: ModeId) => boolean;
  streamChat(req: LLMChatRequest): AsyncIterable<LLMStreamChunk>;
}
