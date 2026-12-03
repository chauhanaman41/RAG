export interface WorkspaceMeta {
  id: string;
  name: string;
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
  page_count: number | null;
  char_count: number;
  workspace_ids: string[];
  status?: "ready";
  created_at: string;
}

export interface StoredDocumentContent {
  id: string;
  title: string;
  doc_hash: string;
  page_count: number | null;
  char_count: number;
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
  ): Promise<{ allowed: boolean; count: number; retryAfterSeconds?: number }>;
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

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface LLMChatRequest {
  system: string;
  messages: ChatTurn[];
  maxTokens: number;
  temperature?: number;
  jsonMode?: boolean;
  signal?: AbortSignal;
}

export interface LLMStreamChunk {
  delta?: string;
  done?: boolean;
  finishReason?: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    reasoning_tokens: number;
  };
}

export interface LLMClient {
  readonly id: "gemini" | "groq";
  readonly model: string;
  streamChat(req: LLMChatRequest): AsyncIterable<LLMStreamChunk>;
}
