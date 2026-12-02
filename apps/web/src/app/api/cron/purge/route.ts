import { getConfig } from "@inkwell/core";
import { getSharedRouter } from "@inkwell/providers";
import { NextResponse } from "next/server";
import { hasCronAuth } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(req: Request) {
  if (!hasCronAuth(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const router = getSharedRouter();
  const ttlMs = getConfig().limits.session_advisory.ttl_days * 86400 * 1000;
  const now = Date.now();
  const sessionIds = await router.state.listSessionIds();

  let purgedCount = 0;
  for (const sid of sessionIds) {
    const meta = await router.state.getSessionMeta(sid);
    if (!meta) continue;
    const lastActive = Date.parse(meta.last_active_at);
    if (!Number.isFinite(lastActive) || now - lastActive > ttlMs) {
      await router.vector.deletePoints(sid);
      await router.state.deleteSessionMeta(sid);
      purgedCount++;
    }
  }

  let heartbeat = { ok: false, latency_ms: 0 };
  try {
    await router.vector.ensureCollection();
    heartbeat = await router.vector.heartbeat();
  } catch {
    heartbeat = { ok: false, latency_ms: -1 };
  }

  const timestamp = new Date(now).toISOString();
  if (heartbeat.ok) {
    await router.state.setJson("cron:last_heartbeat_at", timestamp, 30 * 86400);
  }
  await router.state.setJson("cron:last_purge_at", timestamp, 30 * 86400);

  return NextResponse.json({
    ok: heartbeat.ok,
    purged_sessions: purgedCount,
    checked_sessions: sessionIds.length,
    heartbeat,
    last_heartbeat_at: heartbeat.ok ? timestamp : null,
    last_purge_at: timestamp
  });
}
