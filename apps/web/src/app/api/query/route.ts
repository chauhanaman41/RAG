import { QueryRequestSchema } from "@inkwell/core";
import { runQueryPipeline } from "@inkwell/providers";
import { NextResponse } from "next/server";
import { prepareRequest, sanitizePublicError, sseResponse, withSessionCookie } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    const prep = await prepareRequest(req);
    if (!prep.ok) return prep.response;
    const { ctx } = prep;

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return withSessionCookie(
        NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }),
        ctx
      );
    }

    const parsed = QueryRequestSchema.safeParse(body);
    if (!parsed.success) {
      return withSessionCookie(
        NextResponse.json(
          { error: "Invalid query request", details: parsed.error.flatten() },
          { status: 400 }
        ),
        ctx
      );
    }

    return sseResponse(
      (signal) =>
        runQueryPipeline({
          router: ctx.router,
          sessionId: ctx.sessionId,
          ip: ctx.ip,
          countryCode: ctx.countryCode,
          request: parsed.data,
          signal
        }),
      ctx,
      req.signal
    );
  } catch (err) {
    return NextResponse.json(
      { error: sanitizePublicError(err, "Query failed") },
      { status: 500 }
    );
  }
}
