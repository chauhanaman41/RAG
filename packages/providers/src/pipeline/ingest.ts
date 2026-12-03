import {
  encodeSparseBm25,
  estimateNeurons,
  getConfig,
  sanitizeErrorMessage,
  type IngestBatch
} from "@inkwell/core";
import type { ProviderRouter } from "../router";
import type { DocumentMeta, SessionMeta, VectorPoint } from "../types";

export interface IngestProgressEvent {
  type: "progress" | "done" | "error";
  doc_id: string;
  batch_index: number;
  chunks_stored?: number;
  deduplicated?: boolean;
  neurons_used?: number;
  degraded_rung?: number;
  message?: string;
}

export async function* runIngestPipeline(params: {
  router: ProviderRouter;
  sessionId: string;
  ip: string;
  batch: IngestBatch;
}): AsyncIterable<IngestProgressEvent> {
  const { router, sessionId, ip, batch } = params;
  const cfg = getConfig().limits;

  // Touch session activity (debounced 1h)
  await router.state.touchSession(
    sessionId,
    cfg.session_advisory.ttl_days,
    cfg.session_advisory.touch_debounce_seconds
  );

  let session = await router.state.getSessionMeta(sessionId);
  if (!session) {
    const now = new Date().toISOString();
    session = {
      session_id: sessionId,
      created_at: now,
      last_active_at: now,
      workspaces: [
        {
          id: "default",
          name: "Default Notebook",
          mode: "ask",
          instructions: "",
          doc_ids: [],
          created_at: now,
          updated_at: now
        }
      ],
      documents: [],
      chunk_version: 1
    };
  }

  // Ensure workspace exists
  let workspace = session.workspaces.find((w) => w.id === batch.workspace_id);
  if (!workspace) {
    workspace = session.workspaces[0]!;
  }

  // Per-IP burst cap on first batch of a new document (10 docs/hr)
  if (batch.batch_index === 0) {
    const burst = await router.state.checkSlidingWindow(
      `burst:docs:${ip}`,
      cfg.per_ip.docs_per_hr,
      3600
    );
    if (!burst.allowed) {
      yield {
        type: "error",
        doc_id: batch.doc_id,
        batch_index: batch.batch_index,
        message: "Document upload rate limit reached (10 documents/hour). Please wait before uploading more."
      };
      return;
    }
  }

  // Advisory session chunk cap check
  const existingDoc = session.documents.find((d) => d.doc_id === batch.doc_id);
  const currentTotalChunks = session.documents.reduce((acc, d) => acc + d.chunk_count, 0);
  if (!existingDoc && currentTotalChunks + batch.chunks.length > cfg.session_advisory.max_chunks) {
    yield {
      type: "error",
      doc_id: batch.doc_id,
      batch_index: batch.batch_index,
      message: `Advisory session limit of ${cfg.session_advisory.max_chunks} chunks reached. Delete a document to make room.`
    };
    return;
  }

  // SHA-256 deduplication across existing session documents
  const dupChunks = await router.vector.findByDocHash(sessionId, batch.doc_hash);
  if (dupChunks.length > 0 && batch.batch_index === 0 && !existingDoc) {
    const attached = await router.vector.attachDocToWorkspace(
      sessionId,
      batch.doc_hash,
      workspace.id
    );
    if (attached.docId && !workspace.doc_ids.includes(attached.docId)) {
      workspace.doc_ids.push(attached.docId);
    }
    const existingMeta = session.documents.find((d) => d.doc_hash === batch.doc_hash);
    if (existingMeta && !existingMeta.workspace_ids.includes(workspace.id)) {
      existingMeta.workspace_ids.push(workspace.id);
    }
    session.chunk_version += 1;
    await router.state.saveSessionMeta(session);

    yield {
      type: "done",
      doc_id: attached.docId ?? batch.doc_id,
      batch_index: batch.batch_index,
      chunks_stored: dupChunks.length,
      deduplicated: true,
      neurons_used: 0
    };
    return;
  }

  // Filter out empty or whitespace-only chunks before embedding
  const validChunks = batch.chunks.filter(
    (c) => c.text.trim().length > 0 && c.contextual_text.trim().length > 0
  );
  if (validChunks.length === 0) {
    yield {
      type: "done",
      doc_id: batch.doc_id,
      batch_index: batch.batch_index,
      chunks_stored: 0,
      deduplicated: false,
      neurons_used: 0
    };
    return;
  }

  // Register document metadata immediately upon batch 0 so Workspace Docs stays synced
  const estTokens = validChunks.reduce((acc, c) => acc + c.token_count, 0);
  const inferredBatchChars = validChunks.reduce((acc, c) => acc + c.text.length, 0);
  let docMeta = existingDoc;
  if (!docMeta && batch.batch_index === 0) {
    docMeta = {
      doc_id: batch.doc_id,
      doc_title: batch.doc_title,
      doc_hash: batch.doc_hash,
      template: batch.template,
      chunk_count: 0,
      total_tokens: 0,
      page_count: batch.page_count ?? null,
      char_count: batch.char_count ?? 0,
      workspace_ids: [workspace.id],
      status: batch.total_batches > 1 ? "indexing" : "ready",
      created_at: new Date().toISOString()
    };
    session.documents.push(docMeta);
    if (!workspace.doc_ids.includes(batch.doc_id)) {
      workspace.doc_ids.push(batch.doc_id);
    }
    workspace.updated_at = new Date().toISOString();
    await router.state.saveSessionMeta(session);
  }

  // Reserve worst-case ingest neurons atomically (per-IP + global 2,000-neuron pool)
  const worstCaseNeurons = Math.max(
    1,
    estimateNeurons(router.embedder.model, Math.ceil(estTokens * 1.15), 0)
  );
  const reservation = await router.reserveNeurons("ingest", ip, worstCaseNeurons);
  if (!reservation.ok) {
    if (docMeta) {
      docMeta.status = "partial";
      await router.state.saveSessionMeta(session);
    }
    yield {
      type: "error",
      doc_id: batch.doc_id,
      batch_index: batch.batch_index,
      degraded_rung: 6,
      message: reservation.reason ?? "Daily ingest neuron budget reached; uploads paused until 00:00 UTC."
    };
    return;
  }

  yield {
    type: "progress",
    doc_id: batch.doc_id,
    batch_index: batch.batch_index,
    message: `Embedding batch ${batch.batch_index + 1}/${batch.total_batches}`
  };

  let vectors: number[][];
  let actualNeurons = 0;
  try {
    const embedded = await router.embedder.embed(validChunks.map((c) => c.contextual_text));
    vectors = embedded.vectors;
    actualNeurons = embedded.neuronsUsed;
    router.recordSuccess("embed:cloudflare");
  } catch (err) {
    await router.settleNeurons(reservation, 0);
    router.recordFailure("embed:cloudflare");
    if (docMeta) {
      docMeta.status = "partial";
      await router.state.saveSessionMeta(session);
    }
    yield {
      type: "error",
      doc_id: batch.doc_id,
      batch_index: batch.batch_index,
      degraded_rung: 6,
      message: sanitizeErrorMessage(err, "Embedding service unavailable")
    };
    return;
  }

  await router.settleNeurons(reservation, actualNeurons);

  const points: VectorPoint[] = validChunks.map((c, idx) => ({
    id: c.chunk_id,
    dense_vector: vectors[idx] ?? [],
    sparse_vector: encodeSparseBm25(c.contextual_text, cfg.chunking.sparse_buckets),
    payload: {
      session_id: sessionId,
      workspace_ids: [workspace.id],
      doc_id: c.doc_id,
      doc_title: c.doc_title,
      doc_hash: c.doc_hash,
      kind: "chunk",
      template: c.template,
      chunk_index: c.chunk_index,
      text: c.text,
      contextual_text: c.contextual_text,
      token_count: c.token_count,
      heading_path: c.heading_path,
      page: c.page ?? null,
      bbox: c.bbox ?? null,
      prev_id: c.prev_id,
      next_id: c.next_id,
      keywords: c.keywords,
      entities: c.entities
    }
  }));

  try {
    await router.vector.ensureCollection();
    await router.vector.upsertPoints(points);
  } catch (err) {
    if (docMeta) {
      docMeta.status = "partial";
      await router.state.saveSessionMeta(session);
    }
    yield {
      type: "error",
      doc_id: batch.doc_id,
      batch_index: batch.batch_index,
      degraded_rung: 7,
      message: sanitizeErrorMessage(err, "Vector database unreachable")
    };
    return;
  }

  // Aggregate upload token log (no content stored)
  console.info(
    JSON.stringify({
      event: "ingest_batch",
      batch_chunks: validChunks.length,
      aggregate_tokens: estTokens,
      neurons_used: actualNeurons
    })
  );

  // Update session metadata
  const targetDoc: DocumentMeta = docMeta ?? {
    doc_id: batch.doc_id,
    doc_title: batch.doc_title,
    doc_hash: batch.doc_hash,
    template: batch.template,
    chunk_count: 0,
    total_tokens: 0,
    page_count: batch.page_count ?? null,
    char_count: batch.char_count ?? 0,
    workspace_ids: [workspace.id],
    status: "indexing",
    created_at: new Date().toISOString()
  };
  targetDoc.chunk_count += validChunks.length;
  targetDoc.total_tokens += estTokens;
  if (batch.page_count !== undefined) {
    targetDoc.page_count = batch.page_count;
  }
  if (batch.char_count !== undefined) {
    targetDoc.char_count = batch.char_count;
  } else {
    targetDoc.char_count = (targetDoc.char_count ?? 0) + inferredBatchChars;
  }
  targetDoc.status =
    batch.batch_index + 1 >= batch.total_batches ? "ready" : "indexing";
  if (!targetDoc.workspace_ids.includes(workspace.id)) {
    targetDoc.workspace_ids.push(workspace.id);
  }
  if (!session.documents.some((d) => d.doc_id === targetDoc.doc_id)) {
    session.documents.push(targetDoc);
  }
  if (!workspace.doc_ids.includes(batch.doc_id)) {
    workspace.doc_ids.push(batch.doc_id);
  }
  workspace.updated_at = new Date().toISOString();
  session.chunk_version += 1;
  await router.state.saveSessionMeta(session);

  yield {
    type: "done",
    doc_id: batch.doc_id,
    batch_index: batch.batch_index,
    chunks_stored: validChunks.length,
    deduplicated: false,
    neurons_used: actualNeurons
  };
}
