import { buildPrivacyNotices, getConfig } from "@inkwell/core";
import { getSharedRouter } from "@inkwell/providers";
import { NextResponse } from "next/server";
import { hasConfiguredStorage, hasCronAuth, hasValidSessionSecret } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const isOwner = hasCronAuth(req);
  const router = getSharedRouter();
  const status = await router.getStatus(isOwner);
  const cfg = getConfig();

  const configured = {
    ...(typeof status.configured === "object" && status.configured !== null
      ? (status.configured as Record<string, unknown>)
      : {}),
    storage: hasConfiguredStorage(router),
    session_secret: hasValidSessionSecret()
  };

  const res = NextResponse.json({
    ...status,
    configured,
    privacy_notices: buildPrivacyNotices(cfg.providers),
    limits: {
      payload_bounds: cfg.limits.payload_bounds,
      session_advisory: cfg.limits.session_advisory,
      groq: cfg.limits.groq
    }
  });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
