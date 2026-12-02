import { getConfig, resolveIpCeilings } from "@inkwell/core";
import { utcDayKey } from "@inkwell/providers";
import { NextResponse } from "next/server";
import {
  clearSessionCookieHeader,
  prepareRequest,
  withSessionCookie
} from "@/lib/http";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;
  const cfg = getConfig().limits;

  const existingBeforeTouch = await ctx.router.state.getSessionMeta(ctx.sessionId);
  const evicted = !ctx.isNewSession && existingBeforeTouch === null;

  await ctx.router.state.touchSession(
    ctx.sessionId,
    cfg.session_advisory.ttl_days,
    cfg.session_advisory.touch_debounce_seconds
  );

  const session = await ctx.router.state.getSessionMeta(ctx.sessionId);
  const day = utcDayKey();
  const ipCeil = resolveIpCeilings(ctx.ip);

  const [ipQueryUsed, ipIngestUsed] = await Promise.all([
    ctx.router.state.getInt(`cf:ip:query:${day}:${ctx.ip}`),
    ctx.router.state.getInt(`cf:ip:ingest:${day}:${ctx.ip}`)
  ]);

  const totalChunks = (session?.documents ?? []).reduce((a, d) => a + d.chunk_count, 0);

  return withSessionCookie(
    NextResponse.json({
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
    }),
    ctx
  );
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
