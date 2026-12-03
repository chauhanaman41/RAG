import { getConfig, MAX_WORKSPACE_CHARS } from "@inkwell/core";
import { MemoryStateStore, workspaceTotalChars } from "@inkwell/providers";
import { NextResponse } from "next/server";
import {
  clearSessionCookieHeader,
  prepareRequest,
  sanitizePublicError,
  withSessionCookie
} from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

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
    const evicted =
      !ctx.isNewSession &&
      isPersistentState &&
      existingBeforeTouch === null;

    const docs = session?.documents ?? [];
    const workspaces = session?.workspaces ?? [];
    const workspaceStats: Record<string, { doc_count: number; char_count: number }> = {};
    for (const ws of workspaces) {
      const wsDocs = docs.filter((d) => d.workspace_ids.includes(ws.id));
      workspaceStats[ws.id] = {
        doc_count: wsDocs.length,
        char_count: workspaceTotalChars(docs, ws.id)
      };
    }
    const totalChars = workspaceTotalChars(docs, "default");
    const uniqueDocsById = new Map<string, typeof docs[number]>();
    for (const d of docs) {
      const k = d.id || d.doc_id;
      if (!uniqueDocsById.has(k)) uniqueDocsById.set(k, d);
    }
    const totalAllChars = Array.from(uniqueDocsById.values()).reduce(
      (sum, d) => sum + (d.char_count ?? 0),
      0
    );

    const res = NextResponse.json({
      session_id: ctx.sessionId,
      evicted,
      last_active_at: session?.last_active_at ?? new Date().toISOString(),
      documents: docs,
      workspaces,
      workspace_stats: workspaceStats,
      total_chars: totalAllChars,
      default_workspace_chars: totalChars,
      max_workspace_chars: MAX_WORKSPACE_CHARS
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
    await ctx.router.state.deleteDocumentContent(ctx.sessionId, docId);
    const session = await ctx.router.state.getSessionMeta(ctx.sessionId);
    if (session) {
      session.documents = session.documents.filter((d) => (d.id || d.doc_id) !== docId);
      for (const ws of session.workspaces) {
        ws.doc_ids = ws.doc_ids.filter((id) => id !== docId);
      }
      session.chunk_version += 1;
      await ctx.router.state.saveSessionMeta(session);
      await ctx.router.state.delByPrefix(`cache:${ctx.sessionId}:`);
    }
    return withSessionCookie(new NextResponse(null, { status: 204 }), ctx);
  }

  // Wipe entire session + stored document contents
  await ctx.router.state.deleteSessionMeta(ctx.sessionId);
  const res = new NextResponse(null, { status: 204 });
  res.headers.set("Set-Cookie", clearSessionCookieHeader(req));
  return res;
}
