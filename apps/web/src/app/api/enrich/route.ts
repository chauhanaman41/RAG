import { NextResponse } from "next/server";
import { ndjsonResponse, prepareRequest } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request) {
  const prep = await prepareRequest(req);
  if (!prep.ok) return prep.response;
  return ndjsonResponse(async function* () {
    yield {
      type: "done",
      kind: "summary",
      processed: 0,
      total: 0,
      next_cursor: null,
      summary_ids: []
    };
  }, prep.ctx);
}
