import { EnrichRequestSchema } from "@inkwell/core";
import { runEnrichPipeline } from "@inkwell/providers";
import { NextResponse } from "next/server";
import { ndjsonResponse, prepareRequest, withSessionCookie } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;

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

  const parsed = EnrichRequestSchema.safeParse(body);
  if (!parsed.success) {
    return withSessionCookie(
      NextResponse.json({ error: "Invalid enrich request", details: parsed.error.flatten() }, { status: 400 }),
      ctx
    );
  }

  return ndjsonResponse(
    () =>
      runEnrichPipeline({
        router: ctx.router,
        sessionId: ctx.sessionId,
        ip: ctx.ip,
        request: parsed.data
      }),
    ctx
  );
}
