import {
  encodeSparseBm25,
  estimateTokens,
  extractDeterministicEntities,
  getConfig,
  type EnrichRequest
} from "@inkwell/core";
import { utcDayKey, type ProviderRouter } from "../router";
import type { VectorPoint } from "../types";

export interface EnrichProgressEvent {
  type: "progress" | "done" | "error";
  kind: string;
  processed: number;
  total: number;
  next_cursor: number | null;
  summary_ids?: string[];
  message?: string;
}

export async function* runEnrichPipeline(params: {
  router: ProviderRouter;
  sessionId: string;
  ip: string;
  request: EnrichRequest;
}): AsyncIterable<EnrichProgressEvent> {
  const { router, sessionId, ip, request } = params;
  const cfg = getConfig().limits;
  const day = utcDayKey();

  if (request.mode === "private" && request.kind === "summary") {
    yield {
      type: "error",
      kind: request.kind,
      processed: 0,
      total: 0,
      next_cursor: null,
      message: "Overview summaries run in Standard mode; Private mode uses Balanced retrieval."
    };
    return;
  }

  if (
    (request.kind === "deep_index" && process.env.DEEP_INDEX_ENABLED !== "true") ||
    (request.kind === "hype" && process.env.HYDE_ENABLED !== "true")
  ) {
    yield {
      type: "error",
      kind: request.kind,
      processed: 0,
      total: 0,
      next_cursor: null,
      message: `${request.kind} is disabled in current environment configuration.`
    };
    return;
  }

  const allChunks = await router.vector.listSessionChunks(sessionId, {
    workspaceId: request.workspace,
    docId: request.doc_id,
    kind: "chunk"
  });

  if (allChunks.length === 0) {
    yield {
      type: "done",
      kind: request.kind,
      processed: 0,
      total: 0,
      next_cursor: null,
      summary_ids: []
    };
    return;
  }

  const isSummary = request.kind === "summary";
  const batchGroups: Array<{ title: string; docId: string; docTitle: string; docHash: string; text: string; heading: string[] }> = [];

  if (isSummary) {
    // Group chunks into sections of up to 3 chunks each
    for (let i = 0; i < allChunks.length; i += 3) {
      const slice = allChunks.slice(i, i + 3);
      const first = slice[0]!;
      batchGroups.push({
        title: `${first.doc_title} section ${Math.floor(i / 3) + 1}`,
        docId: first.doc_id,
        docTitle: first.doc_title,
        docHash: first.doc_hash,
        heading: first.heading_path,
        text: slice.map((c) => c.text).join("\n\n")
      });
    }
  } else {
    for (const c of allChunks) {
      batchGroups.push({
        title: c.chunk_id,
        docId: c.doc_id,
        docTitle: c.doc_title,
        docHash: c.doc_hash,
        heading: c.heading_path,
        text: c.text
      });
    }
  }

  const slice = batchGroups.slice(request.cursor, request.cursor + request.batch_size);
  if (slice.length === 0) {
    yield {
      type: "done",
      kind: request.kind,
      processed: batchGroups.length,
      total: batchGroups.length,
      next_cursor: null,
      summary_ids: []
    };
    return;
  }

  // Enforce per-session and per-IP enrichment daily caps
  const sessCapKey = `enrich:sess:${request.kind}:${day}:${sessionId}`;
  const ipCapKey = `enrich:ip:${request.kind}:${day}:${ip}`;
  const sessMax = isSummary
    ? cfg.session_advisory.summary_sections_day
    : cfg.session_advisory.deep_index_chunks_day;
  const ipMax = isSummary
    ? cfg.per_ip.summary_sections_day
    : cfg.per_ip.deep_index_chunks_day;

  const sessRes = await router.state.reserve(sessCapKey, slice.length, sessMax, 172800);
  if (!sessRes.ok) {
    yield {
      type: "error",
      kind: request.kind,
      processed: request.cursor,
      total: batchGroups.length,
      next_cursor: null,
      message: `Session daily ${request.kind} cap (${sessMax}) reached.`
    };
    return;
  }

  const ipRes = await router.state.reserve(ipCapKey, slice.length, ipMax, 172800);
  if (!ipRes.ok) {
    await router.state.refund(sessCapKey, slice.length);
    yield {
      type: "error",
      kind: request.kind,
      processed: request.cursor,
      total: batchGroups.length,
      next_cursor: null,
      message: `Per-IP daily ${request.kind} cap (${ipMax}) reached.`
    };
    return;
  }

  const llms = await router.selectLlmChain(request.mode, 1500);
  const llm = llms[0];
  const createdIds: string[] = [];
  const pointsToUpsert: VectorPoint[] = [];

  for (let i = 0; i < slice.length; i++) {
    const item = slice[i]!;
    let summaryText = item.text.slice(0, 500);

    if (llm) {
      try {
        let generated = "";
        for await (const ev of llm.streamChat({
          system:
            "Summarize the source section concisely in 2-3 factual sentences preserving key entities and numbers. Only use facts in the text.",
          messages: [{ role: "user", content: item.text.slice(0, 3500) }],
          maxTokens: 200,
          temperature: 0.1
        })) {
          if (ev.delta) generated += ev.delta;
        }
        if (generated.trim()) summaryText = generated.trim();
      } catch {
        // Fallback deterministic summary extract (first + last sentence)
        const sents = item.text.split(/(?<=[.!?])\s+/);
        summaryText = [sents[0], sents.length > 1 ? sents[sents.length - 1] : ""]
          .filter(Boolean)
          .join(" ")
          .slice(0, 500);
      }
    }

    const summaryId = `${item.docId}::${isSummary ? "sum" : request.kind}_${request.cursor + i}`;
    const embedded = await router.embedder.embed([summaryText]);
    createdIds.push(summaryId);
    pointsToUpsert.push({
      id: summaryId,
      dense_vector: embedded.vectors[0] ?? [],
      sparse_vector: encodeSparseBm25(summaryText, cfg.chunking.sparse_buckets),
      payload: {
        session_id: sessionId,
        workspace_ids: [request.workspace],
        doc_id: item.docId,
        doc_title: item.docTitle,
        doc_hash: item.docHash,
        kind: isSummary ? "summary" : "entity",
        template: "general",
        chunk_index: request.cursor + i,
        text: summaryText,
        contextual_text: `[${item.docTitle} Summary]\n${summaryText}`,
        token_count: estimateTokens(summaryText),
        heading_path: item.heading,
        prev_id: null,
        next_id: null,
        keywords: [],
        entities: extractDeterministicEntities(summaryText, 8)
      }
    });

    yield {
      type: "progress",
      kind: request.kind,
      processed: request.cursor + i + 1,
      total: batchGroups.length,
      next_cursor:
        request.cursor + i + 1 < batchGroups.length ? request.cursor + i + 1 : null
    };
  }

  if (pointsToUpsert.length > 0) {
    await router.vector.upsertPoints(pointsToUpsert);
  }

  const nextCursor =
    request.cursor + slice.length < batchGroups.length ? request.cursor + slice.length : null;

  yield {
    type: "done",
    kind: request.kind,
    processed: request.cursor + slice.length,
    total: batchGroups.length,
    next_cursor: nextCursor,
    summary_ids: createdIds
  };
}
