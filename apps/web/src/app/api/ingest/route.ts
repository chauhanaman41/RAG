import { UnifiedIngestSchema } from "@inkwell/core";
import { runUnifiedIngest } from "@inkwell/providers";
import { NextResponse } from "next/server";
import { prepareRequest, sanitizePublicError, withSessionCookie } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_REQUEST_BYTES = 4_200_000;

export async function POST(req: Request) {
  try {
    const prep = await prepareRequest(req);
    if (!prep.ok) return prep.response;
    const { ctx } = prep;

    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_REQUEST_BYTES) {
      return withSessionCookie(
        NextResponse.json(
          { error: "Upload request exceeds maximum 1.5 MB payload size." },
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

    const parsed = UnifiedIngestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return withSessionCookie(
        NextResponse.json(
          { error: "Invalid ingest payload", details: parsed.error.flatten() },
          { status: 400 }
        ),
        ctx
      );
    }

    const result = await runUnifiedIngest({
      router: ctx.router,
      sessionId: ctx.sessionId,
      ip: ctx.ip,
      input: {
        ...parsed.data,
        text: parsed.data.text ?? ""
      }
    });

    const body = result.ok
      ? result
      : {
          error: result.message,
          deduplicated: result.deduplicated,
          workspace_chars: result.workspace_chars,
          max_workspace_chars: result.max_workspace_chars
        };

    return withSessionCookie(
      NextResponse.json(body, { status: result.status }),
      ctx
    );
  } catch (err) {
    return NextResponse.json(
      { error: sanitizePublicError(err, "Ingest failed") },
      { status: 500 }
    );
  }
}
