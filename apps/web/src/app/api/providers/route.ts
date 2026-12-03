import { buildPrivacyNotices, getConfig } from "@inkwell/core";
import { getSharedRouter } from "@inkwell/providers";
import { NextResponse } from "next/server";
import { hasCronAuth } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const isOwner = hasCronAuth(req);
  const router = getSharedRouter();
  const status = await router.getStatus(isOwner);
  const cfg = getConfig();

  const res = NextResponse.json({
    ...status,
    privacy_notices: buildPrivacyNotices(cfg.providers),
    reranker_defaults: cfg.providers.rerankers,
    dense_refuse_below: cfg.providers.dense_refuse_below,
    limits: {
      presets: cfg.limits.presets,
      payload_bounds: cfg.limits.payload_bounds,
      session_advisory: cfg.limits.session_advisory
    }
  });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
