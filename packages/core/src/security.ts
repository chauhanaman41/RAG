import { getConfig } from "./config";

const COOKIE_NAME = "inkwell_sid";

export function getSessionCookieName(): string {
  return COOKIE_NAME;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function hmacSign(payload: string, secret: string): Promise<string> {
  const key = await importHmacKey(secret);
  const sig = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload)
  );
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function createSignedSessionToken(
  sessionId: string,
  secret: string
): Promise<string> {
  const sig = await hmacSign(sessionId, secret);
  return `${sessionId}.${sig}`;
}

export async function verifySignedSessionToken(
  token: string | undefined | null,
  secret: string
): Promise<string | null> {
  if (!token || !secret) return null;
  const dotIdx = token.lastIndexOf(".");
  if (dotIdx <= 0) return null;
  const sessionId = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(sessionId) || !/^[a-f0-9]{64}$/.test(providedSig)) {
    return null;
  }
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    sigBytes[i] = Number.parseInt(providedSig.slice(i * 2, i * 2 + 2), 16);
  }
  const key = await importHmacKey(secret);
  const valid = await globalThis.crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    new TextEncoder().encode(sessionId)
  );
  return valid ? sessionId : null;
}

export function generateSessionId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Extracts client IP exclusively from Vercel's x-real-ip header in production.
 * Falls back to 127.0.0.1 only for local development/testing when x-real-ip is absent.
 */
export function extractClientIp(headers: Headers): string {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "127.0.0.1";
}

export function isValidCsrfOrigin(
  method: string,
  headers: Headers,
  expectedAppUrl?: string
): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  if (!expectedAppUrl) return true;

  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(expectedAppUrl).origin;
  } catch {
    return false;
  }

  const origin = headers.get("origin");
  const referer = headers.get("referer");
  const hostHeader = headers.get("x-forwarded-host") ?? headers.get("host");

  if (origin) {
    if (origin === expectedOrigin) return true;
    try {
      const o = new URL(origin);
      const e = new URL(expectedOrigin);
      if (hostHeader && o.host === hostHeader) return true;
      if (
        (o.hostname === "localhost" || o.hostname === "127.0.0.1") &&
        (e.hostname === "localhost" || e.hostname === "127.0.0.1")
      ) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  if (referer) {
    try {
      const r = new URL(referer);
      if (hostHeader && r.host === hostHeader) return true;
      return r.origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  // Require Origin/Referer in browser-like requests if sec-fetch-site is set to cross-site
  const secFetchSite = headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  return true;
}

export function sanitizeErrorMessage(err: unknown, fallback = "Operation failed"): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback;
  const scrubbed = raw
    .replace(/https?:\/\/[^\s"'`]+/gi, "[redacted-url]")
    .replace(
      /\b(?:Bearer\s+)?(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|cfut_[A-Za-z0-9]+|gsk_[A-Za-z0-9]+|AQ\.[A-Za-z0-9_-]+|gQ[A-Za-z0-9_-]+)\b/g,
      "[redacted-secret]"
    );
  return scrubbed.slice(0, 200) || fallback;
}
