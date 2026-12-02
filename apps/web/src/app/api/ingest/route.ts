import { getConfig, IngestBatchSchema } from "@inkwell/core";
import { runIngestPipeline } from "@inkwell/providers";
import { NextResponse } from "next/server";
import { ndjsonResponse, prepareRequest, sanitizePublicError, withSessionCookie } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    const prep = await prepareRequest(req);
    if (!prep.ok) return prep.response;
    const { ctx } = prep;

    const maxBytes = getConfig().limits.payload_bounds.batch_max_bytes;
    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, "utf8") > maxBytes) {
      return withSessionCookie(
        NextResponse.json(
          { error: `Batch exceeds ${maxBytes} byte limit` },
          { status: 413 }
        ),
        ctx
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return withSessionCookie(
        NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 }),
        ctx
      );
    }

    const parsed = IngestBatchSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return withSessionCookie(
        NextResponse.json(
          { error: "Invalid ingest batch", details: parsed.error.flatten() },
          { status: 400 }
        ),
        ctx
      );
    }

    return ndjsonResponse(
      () =>
        runIngestPipeline({
          router: ctx.router,
          sessionId: ctx.sessionId,
          ip: ctx.ip,
          batch: parsed.data
        }),
      ctx
    );
  } catch (err) {
    return NextResponse.json(
      { error: sanitizePublicError(err, "Ingest failed") },
      { status: 500 }
    );
  }
}
