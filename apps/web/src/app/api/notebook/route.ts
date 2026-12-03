import { getConfig, resolveIpCeilings } from "@inkwell/core";
import { MemoryStateStore, utcDayKey } from "@inkwell/providers";
import { NextResponse } from "next/server";
import {
  clearSessionCookieHeader,
  prepareRequest,
  sanitizePublicError,
  withSessionCookie
} from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const prep = await prepareRequest(req);
    if (!prep.ok) return prep.response;
    const { ctx } = prep;
    const cfg = getConfig().limits;

    const existingBeforeTouch = await ctx.router.state.getSessionMeta(ctx.sessionId);
    const isPersistentState = !(ctx.router.state instanceof MemoryStateStore);

    await ctx.router.state.touchSession(
      ctx.sessionId,
      cfg.session_advisory.ttl_days,
      cfg.session_advisory.touch_debounce_seconds
    );

    const session = await ctx.router.state.getSessionMeta(ctx.sessionId);
    let healedFromVector = false;
    if (session && session.documents.length === 0) {
      // Heal session metadata from Qdrant if chunks exist in vector store without Redis doc meta
      try {
        const orphaned = await ctx.router.vector.listSessionChunks(ctx.sessionId, { kind: "chunk" });
        if (orphaned.length > 0) {
          healedFromVector = true;
          const byDoc = new Map<string, typeof orphaned>();
          for (const c of orphaned) {
            const arr = byDoc.get(c.doc_id) ?? [];
            arr.push(c);
            byDoc.set(c.doc_id, arr);
          }
          for (const [docId, list] of byDoc.entries()) {
            const first = list[0]!;
            const maxPage = list.reduce(
              (m, c) => (typeof c.page === "number" && c.page > m ? c.page : m),
              0
            );
            session.documents.push({
              doc_id: docId,
              doc_title: first.doc_title,
              doc_hash: first.doc_hash,
              template: "general",
              chunk_count: list.length,
              total_tokens: list.reduce((a, c) => a + c.token_count, 0),
              page_count: maxPage > 0 ? maxPage : null,
              char_count: list.reduce((a, c) => a + c.text.length, 0),
              workspace_ids: first.workspace_ids,
              status: "ready",
              created_at: new Date().toISOString()
            });
            for (const wsId of first.workspace_ids) {
              const ws = session.workspaces.find((w) => w.id === wsId);
              if (ws && !ws.doc_ids.includes(docId)) ws.doc_ids.push(docId);
            }
          }
          await ctx.router.state.saveSessionMeta(session);
        }
      } catch {
        // Best-effort sync
      }
    }

    const evicted =
      !ctx.isNewSession &&
      isPersistentState &&
      existingBeforeTouch === null &&
      !healedFromVector;

    const day = utcDayKey();
    const ipCeil = resolveIpCeilings(ctx.ip);

    const [ipQueryUsed, ipIngestUsed] = await Promise.all([
      ctx.router.state.getInt(`cf:ip:query:${day}:${ctx.ip}`),
      ctx.router.state.getInt(`cf:ip:ingest:${day}:${ctx.ip}`)
    ]);

    const totalChunks = (session?.documents ?? []).reduce((a, d) => a + d.chunk_count, 0);

    const res = NextResponse.json({
      session_id: ctx.sessionId,
      evicted,
      last_active_at: session?.last_active_at ?? new Date().toISOString(),
      documents: session?.documents ?? [],
      workspaces: session?.workspaces ?? [],
      chunk_count: totalChunks,
      advisory_limits: cfg.session_advisory,
      remaining_quota: {
        ip_query_neurons_remaining: Math.max(0, ipCeil.queryNeuronsDay - ipQueryUsed),
        ip_ingest_neurons_remaining: Math.max(0, ipCeil.ingestNeuronsDay - ipIngestUsed),
        session_chunks_remaining: Math.max(0, cfg.session_advisory.max_chunks - totalChunks)
      }
    });
    res.headers.set("Cache-Control", "no-store");
    return withSessionCookie(res, ctx);
  } catch (err) {
    return NextResponse.json(
      { error: sanitizePublicError(err, "Failed to load notebook") },
      { status: 500 }
    );
  }
}

export async function DELETE(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;

  const url = new URL(req.url);
  const docId = url.searchParams.get("doc_id");

  if (docId) {
    await ctx.router.vector.deletePoints(ctx.sessionId, { docId });
    const session = await ctx.router.state.getSessionMeta(ctx.sessionId);
  if (session && session.documents.length === 0) {
    // Heal session metadata from Qdrant if chunks exist in vector store without Redis doc meta
    try {
      const orphaned = await ctx.router.vector.listSessionChunks(ctx.sessionId, { kind: "chunk" });
      if (orphaned.length > 0) {
        const byDoc = new Map<string, typeof orphaned>();
        for (const c of orphaned) {
          const arr = byDoc.get(c.doc_id) ?? [];
          arr.push(c);
          byDoc.set(c.doc_id, arr);
        }
        for (const [docId, list] of byDoc.entries()) {
          const first = list[0]!;
          session.documents.push({
            doc_id: docId,
            doc_title: first.doc_title,
            doc_hash: first.doc_hash,
            template: "general",
            chunk_count: list.length,
            total_tokens: list.reduce((a, c) => a + c.token_count, 0),
            workspace_ids: first.workspace_ids,
            status: "ready",
            created_at: new Date().toISOString()
          });
          for (const wsId of first.workspace_ids) {
            const ws = session.workspaces.find((w) => w.id === wsId);
            if (ws && !ws.doc_ids.includes(docId)) ws.doc_ids.push(docId);
          }
        }
        await ctx.router.state.saveSessionMeta(session);
      }
    } catch {
      // Best-effort sync
    }
  }
    if (session) {
      session.documents = session.documents.filter((d) => d.doc_id !== docId);
      for (const ws of session.workspaces) {
        ws.doc_ids = ws.doc_ids.filter((id) => id !== docId);
      }
      session.chunk_version += 1;
      await ctx.router.state.saveSessionMeta(session);
      await ctx.router.state.delByPrefix(`cache:${ctx.sessionId}:`);
    }
    return withSessionCookie(new NextResponse(null, { status: 204 }), ctx);
  }

  // Wipe entire session
  await ctx.router.vector.deletePoints(ctx.sessionId);
  await ctx.router.state.deleteSessionMeta(ctx.sessionId);
  const res = new NextResponse(null, { status: 204 });
  res.headers.set("Set-Cookie", clearSessionCookieHeader(req));
  return res;
}
