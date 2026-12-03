import {
  chunkDocument,
  getConfig,
  sha256Hex,
  type ChunkInput,
  type IngestBatch,
  type ParsedBlock,
  type TemplateId
} from "@inkwell/core";

export interface WorkerChunkRequest {
  id: string;
  docId: string;
  docTitle: string;
  workspaceId: string;
  template: TemplateId | "auto";
  fileName?: string;
  text: string;
  blocks?: ParsedBlock[];
  pageCount?: number | null;
  charCount?: number;
}

export interface WorkerChunkResponse {
  id: string;
  template: TemplateId;
  docHash: string;
  totalChunks: number;
  truncatedFrom?: number;
  batches: IngestBatch[];
  error?: string;
}

export async function buildIngestBatches(req: WorkerChunkRequest): Promise<WorkerChunkResponse> {
  const cfg = getConfig().limits.payload_bounds;
  const maxSessionChunks = getConfig().limits.session_advisory.max_chunks;
  const docHash = await sha256Hex(req.text);
  const { template, chunks: rawChunks } = chunkDocument({
    docId: req.docId,
    docTitle: req.docTitle,
    docHash,
    workspaceId: req.workspaceId,
    template: req.template,
    fileName: req.fileName,
    text: req.text,
    blocks: req.blocks
  });

  let truncatedFrom: number | undefined;
  let chunks = rawChunks;
  if (rawChunks.length > maxSessionChunks) {
    truncatedFrom = rawChunks.length;
    chunks = rawChunks.slice(0, maxSessionChunks);
    const last = chunks[chunks.length - 1];
    if (last) last.next_id = null;
  }

  const rawBatches: ChunkInput[][] = [];
  let current: ChunkInput[] = [];
  let currentBytes = 512;

  for (const chunk of chunks) {
    const chunkBytes = new TextEncoder().encode(JSON.stringify(chunk)).length + 16;
    if (
      current.length > 0 &&
      (current.length >= cfg.batch_max_chunks || currentBytes + chunkBytes > cfg.batch_max_bytes - 10_000)
    ) {
      rawBatches.push(current);
      current = [];
      currentBytes = 512;
    }
    current.push(chunk);
    currentBytes += chunkBytes;
  }
  if (current.length > 0) rawBatches.push(current);

  const batches: IngestBatch[] = rawBatches.map((group, idx) => ({
    doc_id: req.docId,
    doc_title: req.docTitle,
    doc_hash: docHash,
    workspace_id: req.workspaceId,
    template,
    page_count: req.pageCount ?? null,
    char_count: req.charCount ?? req.text.length,
    total_chunks: chunks.length,
    batch_index: idx,
    total_batches: rawBatches.length,
    chunks: group
  }));

  return {
    id: req.id,
    template,
    docHash,
    totalChunks: chunks.length,
    truncatedFrom,
    batches
  };
}
