import { getConfig, WorkspaceActionSchema } from "@inkwell/core";
import { NextResponse } from "next/server";
import { prepareRequest, type RequestContext, withSessionCookie } from "@/lib/http";

export const runtime = "nodejs";

async function loadOrInitSession(ctx: RequestContext) {
  const cfg = getConfig().limits;
  await ctx.router.state.touchSession(
    ctx.sessionId,
    cfg.session_advisory.ttl_days,
    cfg.session_advisory.touch_debounce_seconds
  );
  return (await ctx.router.state.getSessionMeta(ctx.sessionId))!;
}

export async function GET(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const session = await loadOrInitSession(prep.ctx);
  return withSessionCookie(NextResponse.json({ workspaces: session.workspaces }), prep.ctx);
}

export async function POST(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withSessionCookie(NextResponse.json({ error: "Invalid JSON" }, { status: 400 }), ctx);
  }

  const parsed = WorkspaceActionSchema.safeParse({
    action: "create",
    ...(typeof body === "object" && body !== null ? body : {})
  });
  if (!parsed.success || parsed.data.action !== "create") {
    return withSessionCookie(NextResponse.json({ error: "Invalid workspace payload" }, { status: 400 }), ctx);
  }

  const session = await loadOrInitSession(ctx);
  const maxWs = getConfig().limits.session_advisory.max_workspaces;
  if (session.workspaces.length >= maxWs) {
    return withSessionCookie(
      NextResponse.json({ error: `Maximum ${maxWs} workspaces per session reached` }, { status: 400 }),
      ctx
    );
  }

  const now = new Date().toISOString();
  const ws = {
    id: `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: parsed.data.name,
    mode: parsed.data.mode,
    instructions: parsed.data.instructions,
    doc_ids: [],
    created_at: now,
    updated_at: now
  };
  session.workspaces.push(ws);
  await ctx.router.state.saveSessionMeta(session);
  return withSessionCookie(NextResponse.json({ workspace: ws }, { status: 201 }), ctx);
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

  const parsed = WorkspaceActionSchema.safeParse(body);
  if (!parsed.success) {
    return withSessionCookie(
      NextResponse.json({ error: "Invalid workspace update", details: parsed.error.flatten() }, { status: 400 }),
      ctx
    );
  }

  const session = await loadOrInitSession(ctx);
  const data = parsed.data;

  if (data.action === "update") {
    const ws = session.workspaces.find((w) => w.id === data.workspace_id);
    if (!ws) return withSessionCookie(NextResponse.json({ error: "Workspace not found" }, { status: 404 }), ctx);
    if (data.name !== undefined) ws.name = data.name;
    if (data.mode !== undefined) ws.mode = data.mode;
    if (data.instructions !== undefined) ws.instructions = data.instructions;
    ws.updated_at = new Date().toISOString();
    session.chunk_version += 1;
    await ctx.router.state.saveSessionMeta(session);
    return withSessionCookie(NextResponse.json({ workspace: ws }), ctx);
  }

  if (data.action === "attach") {
    const ws = session.workspaces.find((w) => w.id === data.workspace_id);
    if (!ws) return withSessionCookie(NextResponse.json({ error: "Workspace not found" }, { status: 404 }), ctx);
    const key = data.doc_hash ?? data.doc_id;
    if (!key) return withSessionCookie(NextResponse.json({ error: "doc_id or doc_hash required" }, { status: 400 }), ctx);
    const res = await ctx.router.vector.attachDocToWorkspace(ctx.sessionId, key, ws.id);
    if (!res.docId) return withSessionCookie(NextResponse.json({ error: "Document not found" }, { status: 404 }), ctx);
    if (!ws.doc_ids.includes(res.docId)) ws.doc_ids.push(res.docId);
    const doc = session.documents.find((d) => d.doc_id === res.docId);
    if (doc && !doc.workspace_ids.includes(ws.id)) doc.workspace_ids.push(ws.id);
    ws.updated_at = new Date().toISOString();
    session.chunk_version += 1;
    await ctx.router.state.saveSessionMeta(session);
    return withSessionCookie(NextResponse.json({ attached_doc_id: res.docId, updated_points: res.updated, workspace: ws }), ctx);
  }

  if (data.action === "detach") {
    const ws = session.workspaces.find((w) => w.id === data.workspace_id);
    if (!ws) return withSessionCookie(NextResponse.json({ error: "Workspace not found" }, { status: 404 }), ctx);
    const res = await ctx.router.vector.detachDocFromWorkspace(ctx.sessionId, data.doc_id, ws.id);
    ws.doc_ids = ws.doc_ids.filter((id) => id !== data.doc_id);
    const doc = session.documents.find((d) => d.doc_id === data.doc_id);
    if (doc) {
      doc.workspace_ids = doc.workspace_ids.filter((id) => id !== ws.id);
      if (doc.workspace_ids.length === 0) {
        session.documents = session.documents.filter((d) => d.doc_id !== data.doc_id);
      }
    }
    ws.updated_at = new Date().toISOString();
    session.chunk_version += 1;
    await ctx.router.state.saveSessionMeta(session);
    return withSessionCookie(NextResponse.json({ ...res, workspace: ws }), ctx);
  }

  return withSessionCookie(NextResponse.json({ error: "Unsupported action" }, { status: 400 }), ctx);
}

export async function DELETE(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;

  const wsId = new URL(req.url).searchParams.get("workspace_id");
  if (!wsId || wsId === "default") {
    return withSessionCookie(
      NextResponse.json({ error: "Cannot delete default workspace" }, { status: 400 }),
      ctx
    );
  }

  const session = await loadOrInitSession(ctx);
  const ws = session.workspaces.find((w) => w.id === wsId);
  if (!ws) return withSessionCookie(NextResponse.json({ error: "Workspace not found" }, { status: 404 }), ctx);

  for (const docId of [...ws.doc_ids]) {
    await ctx.router.vector.detachDocFromWorkspace(ctx.sessionId, docId, wsId);
    const doc = session.documents.find((d) => d.doc_id === docId);
    if (doc) {
      doc.workspace_ids = doc.workspace_ids.filter((id) => id !== wsId);
      if (doc.workspace_ids.length === 0) {
        session.documents = session.documents.filter((d) => d.doc_id !== docId);
      }
    }
  }
  session.workspaces = session.workspaces.filter((w) => w.id !== wsId);
  session.chunk_version += 1;
  await ctx.router.state.saveSessionMeta(session);
  return withSessionCookie(NextResponse.json({ deleted: wsId }), ctx);
}
