import {
  chunkDocument,
  ChunkPatchSchema,
  encodeSparseBm25,
  estimateTokens,
  getConfig,
  mmrSelect,
  rrfFuse,
  toRetrievedSources
} from "@inkwell/core";
import { NextResponse } from "next/server";
import { prepareRequest, withSessionCookie } from "@/lib/http";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;

  const url = new URL(req.url);
  const workspaceId = url.searchParams.get("workspace") ?? undefined;
  const docId = url.searchParams.get("doc_id") ?? undefined;
  const testQ = url.searchParams.get("test_q")?.trim();

  if (testQ) {
    const cfg = getConfig().limits;
    const emb = await ctx.router.embedder.embed([testQ]);
    const qVec = emb.vectors[0] ?? [];
    const sVec = encodeSparseBm25(testQ, cfg.chunking.sparse_buckets);
    const hybrid = await ctx.router.vector.searchHybrid({
      sessionId: ctx.sessionId,
      workspaceId: workspaceId ?? "default",
      denseVector: qVec,
      sparseVector: sVec,
      denseTopK: cfg.retrieval.dense_top_k,
      sparseTopK: cfg.retrieval.sparse_top_k,
      docIds: docId ? [docId] : undefined
    });
    const fused = rrfFuse(hybrid.dense, hybrid.sparse);
    const mmr = mmrSelect(fused, qVec, cfg.retrieval.mmr_lambda, cfg.retrieval.mmr_keep);
    const rerankChain = await ctx.router.selectRerankChain("standard");
    let ranked = mmr;
    if (rerankChain[0] && mmr.length > 0) {
      const rr = await rerankChain[0].rerank(
        testQ,
        mmr.map((c) => c.text)
      );
      ranked = mmr
        .map((c, idx) => ({ ...c, rerank_score: rr.scores[idx] ?? 0 }))
        .sort((a, b) => (b.rerank_score ?? 0) - (a.rerank_score ?? 0));
    }
    return withSessionCookie(
      NextResponse.json({
        query: testQ,
        results: toRetrievedSources(ranked.slice(0, 6), testQ)
      }),
      ctx
    );
  }

  const chunks = await ctx.router.vector.listSessionChunks(ctx.sessionId, {
    workspaceId,
    docId,
    kind: "chunk"
  });
  return withSessionCookie(NextResponse.json({ chunks }), ctx);
}

export async function PATCH(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withSessionCookie(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), ctx);
  }

  const parsed = ChunkPatchSchema.safeParse(body);
  if (!parsed.success) {
    return withSessionCookie(
      NextResponse.json({ error: "Invalid chunk update", details: parsed.error.flatten() }, { status: 400 }),
      ctx
    );
  }

  const cfg = getConfig().limits;
  const data = parsed.data;
  const session = await ctx.router.state.getSessionMeta(ctx.sessionId);

  if (data.action === "edit") {
    const existing = (await ctx.router.vector.getChunksByIds(ctx.sessionId, [data.chunk_id]))[0];
    if (!existing) return withSessionCookie(NextResponse.json({ error: "Chunk not found" }, { status: 404 }), ctx);
    const contextual = `[${existing.doc_title}${existing.heading_path.length ? ` > ${existing.heading_path.join(" / ")}` : ""}]\n${data.text}`;
    const emb = await ctx.router.embedder.embed([contextual]);
    await ctx.router.vector.updateChunkText(ctx.sessionId, data.chunk_id, {
      text: data.text,
      contextual_text: contextual,
      token_count: Math.min(cfg.chunking.max_tokens, estimateTokens(data.text)),
      dense_vector: emb.vectors[0] ?? [],
      sparse_vector: encodeSparseBm25(contextual, cfg.chunking.sparse_buckets)
    });
  } else if (data.action === "merge") {
    const items = await ctx.router.vector.getChunksByIds(ctx.sessionId, [
      data.chunk_id,
      data.next_chunk_id
    ]);
    const first = items.find((c) => c.chunk_id === data.chunk_id);
    const second = items.find((c) => c.chunk_id === data.next_chunk_id);
    if (!first || !second) {
      return withSessionCookie(NextResponse.json({ error: "Chunks not found" }, { status: 404 }), ctx);
    }
    const mergedText = `${first.text}\n\n${second.text}`;
    const contextual = `[${first.doc_title}]\n${mergedText}`;
    const emb = await ctx.router.embedder.embed([contextual]);
    await ctx.router.vector.updateChunkText(ctx.sessionId, first.chunk_id, {
      text: mergedText,
      contextual_text: contextual,
      token_count: Math.min(cfg.chunking.max_tokens, estimateTokens(mergedText)),
      dense_vector: emb.vectors[0] ?? [],
      sparse_vector: encodeSparseBm25(contextual, cfg.chunking.sparse_buckets)
    });
    await ctx.router.vector.deletePoints(ctx.sessionId, { chunkId: second.chunk_id });
  } else if (data.action === "split") {
    const existing = (await ctx.router.vector.getChunksByIds(ctx.sessionId, [data.chunk_id]))[0];
    if (!existing || data.split_at >= existing.text.length) {
      return withSessionCookie(NextResponse.json({ error: "Invalid split point" }, { status: 400 }), ctx);
    }
    const leftText = existing.text.slice(0, data.split_at).trim();
    const rightText = existing.text.slice(data.split_at).trim();
    if (!leftText || !rightText) {
      return withSessionCookie(NextResponse.json({ error: "Empty half on split" }, { status: 400 }), ctx);
    }
    const leftCtx = `[${existing.doc_title}]\n${leftText}`;
    const rightCtx = `[${existing.doc_title}]\n${rightText}`;
    const emb = await ctx.router.embedder.embed([leftCtx, rightCtx]);
    await ctx.router.vector.updateChunkText(ctx.sessionId, existing.chunk_id, {
      text: leftText,
      contextual_text: leftCtx,
      token_count: Math.min(cfg.chunking.max_tokens, estimateTokens(leftText)),
      dense_vector: emb.vectors[0] ?? [],
      sparse_vector: encodeSparseBm25(leftCtx, cfg.chunking.sparse_buckets)
    });
    const newId = `${existing.chunk_id}_s${Date.now().toString(36)}`;
    await ctx.router.vector.upsertPoints([
      {
        id: newId,
        dense_vector: emb.vectors[1] ?? [],
        sparse_vector: encodeSparseBm25(rightCtx, cfg.chunking.sparse_buckets),
        payload: {
          session_id: ctx.sessionId,
          workspace_ids: existing.workspace_ids,
          doc_id: existing.doc_id,
          doc_title: existing.doc_title,
          doc_hash: existing.doc_hash,
          kind: "chunk",
          template: "general",
          chunk_index: 999,
          text: rightText,
          contextual_text: rightCtx,
          token_count: Math.min(cfg.chunking.max_tokens, estimateTokens(rightText)),
          heading_path: existing.heading_path,
          prev_id: existing.chunk_id,
          next_id: existing.next_id,
          keywords: existing.keywords,
          entities: existing.entities
        }
      }
    ]);
  } else if (data.action === "rechunk") {
    const docChunks = await ctx.router.vector.listSessionChunks(ctx.sessionId, {
      docId: data.doc_id,
      kind: "chunk"
    });
    if (docChunks.length === 0) {
      return withSessionCookie(NextResponse.json({ error: "Document not found" }, { status: 404 }), ctx);
    }
    const first = docChunks[0]!;
    const joined = docChunks.map((c) => c.text).join("\n\n");
    const rechunked = chunkDocument({
      docId: first.doc_id,
      docTitle: first.doc_title,
      docHash: first.doc_hash,
      workspaceId: first.workspace_ids[0] ?? "default",
      template: data.template,
      text: joined
    });
    const emb = await ctx.router.embedder.embed(rechunked.chunks.map((c) => c.contextual_text));
    await ctx.router.vector.deletePoints(ctx.sessionId, { docId: data.doc_id });
    await ctx.router.vector.upsertPoints(
      rechunked.chunks.map((c, idx) => ({
        id: c.chunk_id,
        dense_vector: emb.vectors[idx] ?? [],
        sparse_vector: encodeSparseBm25(c.contextual_text, cfg.chunking.sparse_buckets),
        payload: {
          session_id: ctx.sessionId,
          workspace_ids: first.workspace_ids,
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
          prev_id: c.prev_id,
          next_id: c.next_id,
          keywords: c.keywords,
          entities: c.entities
        }
      }))
    );
    if (session) {
      const docMeta = session.documents.find((d) => d.doc_id === data.doc_id);
      if (docMeta) {
        docMeta.template = data.template;
        docMeta.chunk_count = rechunked.chunks.length;
      }
    }
  }

  if (session) {
    session.chunk_version += 1;
    await ctx.router.state.saveSessionMeta(session);
  }
  await ctx.router.state.delByPrefix(`cache:${ctx.sessionId}:`);

  return withSessionCookie(NextResponse.json({ ok: true }), ctx);
}

export async function DELETE(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;

  const chunkId = new URL(req.url).searchParams.get("chunk_id");
  if (!chunkId) {
    return withSessionCookie(NextResponse.json({ error: "chunk_id required" }, { status: 400 }), ctx);
  }

  const deleted = await ctx.router.vector.deletePoints(ctx.sessionId, { chunkId });
  const session = await ctx.router.state.getSessionMeta(ctx.sessionId);
  if (session) {
    session.chunk_version += 1;
    await ctx.router.state.saveSessionMeta(session);
  }
  await ctx.router.state.delByPrefix(`cache:${ctx.sessionId}:`);

  return withSessionCookie(NextResponse.json({ deleted }), ctx);
}
