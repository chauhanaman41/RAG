import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createSignedSessionToken,
  extractClientIp,
  GEO_BLOCK_MESSAGE,
  generateSessionId,
  getConfig,
  getSessionCookieName,
  isBlockedCountry,
  isValidCsrfOrigin,
  sanitizeErrorMessage,
  verifySignedSessionToken
} from "@inkwell/core";
import { getSharedRouter, MemoryStateStore, type ProviderRouter } from "@inkwell/providers";
import { NextResponse } from "next/server";

declare global {
  var __inkwellDevSessionSecret: string | undefined;
}

export function isVercelRuntime(): boolean {
  return process.env.VERCEL === "1" || process.env.VERCEL === "true";
}

export function hasValidSessionSecret(): boolean {
  const s = process.env.SESSION_SECRET?.trim();
  return Boolean(s && s.length >= 32);
}

export function hasConfiguredStorage(router: ProviderRouter = getSharedRouter()): boolean {
  return !(router.state instanceof MemoryStateStore);
}

export function sanitizePublicError(err: unknown, fallback = "Request failed"): string {
  const scrubbed = sanitizeErrorMessage(err, fallback);
  return process.env.NODE_ENV === "production" ? scrubbed.slice(0, 140) : scrubbed;
}

export interface RequestContext {
  sessionId: string;
  ip: string;
  countryCode: string | null;
  isNewSession: boolean;
  setCookieHeader: string | null;
  router: ProviderRouter;
}

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function getSessionSecret(): string | null {
  const s = process.env.SESSION_SECRET?.trim();
  if (s && s.length >= 32) return s;
  if (isVercelRuntime()) {
    return null;
  }
  if (!globalThis.__inkwellDevSessionSecret) {
    globalThis.__inkwellDevSessionSecret = randomBytes(32).toString("hex");
  }
  return globalThis.__inkwellDevSessionSecret;
}

function buildSessionCookie(token: string, maxAgeSeconds: number, isHttps: boolean): string {
  return [
    `${getSessionCookieName()}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
    isHttps ? "Secure" : ""
  ]
    .filter(Boolean)
    .join("; ");
}

function isHttpsRequest(req: Request): boolean {
  if ((process.env.NEXT_PUBLIC_APP_URL ?? "").startsWith("https://")) return true;
  if (req.headers.get("x-forwarded-proto") === "https") return true;
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export async function prepareRequest(
  req: Request,
  router: ProviderRouter = getSharedRouter()
): Promise<
  | { ok: true; ctx: RequestContext }
  | { ok: false; response: NextResponse }
> {
  const countryCode = req.headers.get("x-vercel-ip-country");
  if (isBlockedCountry(countryCode)) {
    return {
      ok: false,
      response: NextResponse.json({ error: GEO_BLOCK_MESSAGE, code: "GEO_BLOCKED" }, { status: 451 })
    };
  }

  if (!isValidCsrfOrigin(req.method, req.headers, process.env.NEXT_PUBLIC_APP_URL)) {
    return {
      ok: false,
      response: NextResponse.json({ error: "CSRF origin check failed" }, { status: 403 })
    };
  }

  if (isVercelRuntime() && !hasConfiguredStorage(router)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Storage not configured", code: "STORAGE_NOT_CONFIGURED" },
        { status: 503 }
      )
    };
  }

  const secret = getSessionSecret();
  if (!secret) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Storage not configured (SESSION_SECRET missing or under 32 characters).",
          code: "SESSION_SECRET_MISSING"
        },
        { status: 503 }
      )
    };
  }
  const rawToken = parseCookieValue(req.headers.get("cookie"), getSessionCookieName());
  let sessionId = await verifySignedSessionToken(rawToken, secret);
  let isNewSession = false;
  let setCookieHeader: string | null = null;

  if (!sessionId) {
    sessionId = generateSessionId();
    isNewSession = true;
    const signed = await createSignedSessionToken(sessionId, secret);
    const ttlSec = getConfig().limits.session_advisory.ttl_days * 86400;
    setCookieHeader = buildSessionCookie(signed, ttlSec, isHttpsRequest(req));
  }

  const rawRealIp = req.headers.get("x-real-ip")?.trim();
  const ip = rawRealIp || (isVercelRuntime() ? extractClientIp(req.headers) : `local:${sessionId}`);

  return {
    ok: true,
    ctx: {
      sessionId,
      ip,
      countryCode,
      isNewSession,
      setCookieHeader,
      router
    }
  };
}

export function clearSessionCookieHeader(req?: Request): string {
  return buildSessionCookie("", 0, req ? isHttpsRequest(req) : false);
}

export function withSessionCookie(res: NextResponse, ctx: RequestContext): NextResponse {
  if (ctx.setCookieHeader) {
    res.headers.set("Set-Cookie", ctx.setCookieHeader);
  }
  return res;
}

export function sseResponse(
  streamFactory: (signal: AbortSignal) => AsyncIterable<unknown>,
  ctx?: RequestContext,
  requestSignal?: AbortSignal
): Response {
  const encoder = new TextEncoder();
  const ac = new AbortController();
  if (requestSignal) {
    if (requestSignal.aborted) {
      ac.abort(requestSignal.reason);
    } else {
      requestSignal.addEventListener("abort", () => ac.abort(requestSignal.reason), { once: true });
    }
  }

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const ev of streamFactory(ac.signal)) {
          if (ac.signal.aborted) break;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          const msg = sanitizePublicError(err, "Stream error");
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "error", code: "INTERNAL", message: msg, retryable: true })}\n\n`
            )
          );
        }
      } finally {
        try {
          controller.close();
        } catch {
          // Stream already closed/cancelled
        }
      }
    },
    cancel(reason) {
      ac.abort(reason);
    }
  });

  const headers: Record<string, string> = {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive"
  };
  if (ctx?.setCookieHeader) headers["Set-Cookie"] = ctx.setCookieHeader;
  return new Response(stream, { status: 200, headers });
}

export function ndjsonResponse(
  streamFactory: () => AsyncIterable<unknown>,
  ctx?: RequestContext
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const item of streamFactory()) {
          controller.enqueue(encoder.encode(`${JSON.stringify(item)}\n`));
        }
      } catch (err) {
        const msg = sanitizePublicError(err, "Stream error");
        controller.enqueue(encoder.encode(`${JSON.stringify({ type: "error", message: msg })}\n`));
      } finally {
        controller.close();
      }
    }
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform"
  };
  if (ctx?.setCookieHeader) headers["Set-Cookie"] = ctx.setCookieHeader;
  return new Response(stream, { status: 200, headers });
}

export function hasCronAuth(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = req.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  const aBuf = Buffer.from(auth, "utf8");
  const bBuf = Buffer.from(expected, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}
