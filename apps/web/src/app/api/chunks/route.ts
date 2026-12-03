import { NextResponse } from "next/server";
import { prepareRequest, withSessionCookie } from "@/lib/http";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  const { ctx } = prep;
  const session = await ctx.router.state.getSessionMeta(ctx.sessionId);
  const url = new URL(req.url);
  const workspaceId = url.searchParams.get("workspace") ?? "default";
  const docs = (session?.documents ?? []).filter((d) => d.workspace_ids.includes(workspaceId));

  const chunks = [];
  for (const d of docs) {
    const content = await ctx.router.state.getDocumentContent(ctx.sessionId, d.id || d.doc_id);
    if (!content) continue;
    for (const pageKey of Object.keys(content.pages).sort((a, b) => Number(a) - Number(b))) {
      chunks.push({
        chunk_id: `${content.id}::p${pageKey}`,
        doc_id: content.id,
        doc_title: content.title,
        doc_hash: content.doc_hash,
        workspace_ids: d.workspace_ids,
        kind: "chunk",
        text: content.pages[pageKey] ?? "",
        contextual_text: `[${content.title} | Page ${pageKey}]\n${content.pages[pageKey] ?? ""}`,
        token_count: Math.ceil((content.pages[pageKey] ?? "").length / 4),
        heading_path: [`Page ${pageKey}`],
        page: Number(pageKey),
        bbox: null,
        prev_id: null,
        next_id: null,
        keywords: [],
        entities: []
      });
    }
  }
  return withSessionCookie(NextResponse.json({ chunks, results: [] }), ctx);
}

export async function PATCH(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  return withSessionCookie(
    NextResponse.json({ error: "Chunk editing is retired in v1 document-page storage." }, { status: 410 }),
    prep.ctx
  );
}

export async function DELETE(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  return withSessionCookie(
    NextResponse.json({ error: "Use DELETE /api/notebook?doc_id=... to remove a document." }, { status: 410 }),
    prep.ctx
  );
}
