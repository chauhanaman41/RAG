import { getConfig } from "@inkwell/core";
import type { ReserveResult, SessionMeta, StateStore, StoredDocumentContent } from "../types";

const REDIS_DOC_CMD_MAX_BYTES = 750_000;
const UTF8_ENCODER = new TextEncoder();

interface StoredDocumentManifest {
  id: string;
  title: string;
  doc_hash: string;
  page_count: number | null;
  char_count: number;
  created_at: string;
  parts: number;
}

interface StoredDocumentPart {
  entries: Array<[string, string]>;
}

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

function setCommandByteLength(key: string, payload: unknown, ttlSeconds: number): number {
  return utf8ByteLength(JSON.stringify(["SET", key, JSON.stringify(payload), "EX", ttlSeconds]));
}

function safeSliceBoundary(text: string, maxChars: number): number {
  let end = Math.min(text.length, Math.max(1, maxChars));
  if (end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end = Math.max(1, end - 1);
    }
  }
  return end;
}

function buildDocumentStorageEntries(
  baseKey: string,
  doc: StoredDocumentContent,
  ttlSeconds: number,
  maxCmdBytes = REDIS_DOC_CMD_MAX_BYTES
): Array<{ key: string; value: unknown }> {
  if (setCommandByteLength(baseKey, doc, ttlSeconds) <= maxCmdBytes) {
    return [{ key: baseKey, value: doc }];
  }

  const pageEntries = Object.entries(doc.pages).sort((a, b) => Number(a[0]) - Number(b[0]));
  const parts: StoredDocumentPart[] = [];
  let currentEntries: Array<[string, string]> = [];

  const flushCurrent = () => {
    if (currentEntries.length > 0) {
      parts.push({ entries: currentEntries });
      currentEntries = [];
    }
  };

  for (const [pageKey, pageText] of pageEntries) {
    let remaining = pageText;
    while (remaining.length > 0) {
      const partKey = `${baseKey}:part:${parts.length}`;
      const candidateEntries: Array<[string, string]> = [...currentEntries, [pageKey, remaining]];
      if (setCommandByteLength(partKey, { entries: candidateEntries }, ttlSeconds) <= maxCmdBytes) {
        currentEntries = candidateEntries;
        remaining = "";
        break;
      }

      if (currentEntries.length > 0) {
        flushCurrent();
        continue;
      }

      // Single page exceeds empty-part byte budget: binary-search largest safe UTF-16 slice
      let lo = 1;
      let hi = remaining.length;
      let best = 1;
      while (lo <= hi) {
        const mid = safeSliceBoundary(remaining, Math.floor((lo + hi) / 2));
        const slice = remaining.slice(0, mid);
        if (setCommandByteLength(partKey, { entries: [[pageKey, slice]] }, ttlSeconds) <= maxCmdBytes) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      best = safeSliceBoundary(remaining, best);
      parts.push({ entries: [[pageKey, remaining.slice(0, best)]] });
      remaining = remaining.slice(best);
    }
  }
  flushCurrent();

  const manifest: StoredDocumentManifest = {
    id: doc.id,
    title: doc.title,
    doc_hash: doc.doc_hash,
    page_count: doc.page_count,
    char_count: doc.char_count,
    created_at: doc.created_at,
    parts: parts.length
  };

  const out: Array<{ key: string; value: unknown }> = [];
  for (let i = 0; i < parts.length; i++) {
    out.push({ key: `${baseKey}:part:${i}`, value: parts[i]! });
  }
  out.push({ key: baseKey, value: manifest });
  return out;
}

function isManifest(val: unknown): val is StoredDocumentManifest {
  return (
    Boolean(val) &&
    typeof val === "object" &&
    typeof (val as StoredDocumentManifest).parts === "number" &&
    !("pages" in (val as Record<string, unknown>))
  );
}

interface StoredEntry {
  value: unknown;
  expiresAt: number | null;
}

function defaultSessionMeta(sessionId: string): SessionMeta {
  const now = new Date().toISOString();
  return {
    session_id: sessionId,
    created_at: now,
    last_active_at: now,
    workspaces: [
      {
        id: "default",
        name: "Default Notebook",
        doc_ids: [],
        created_at: now,
        updated_at: now
      }
    ],
    documents: [],
    chunk_version: 1
  };
}

export class MemoryStateStore implements StateStore {
  private kv = new Map<string, StoredEntry>();
  private sliding = new Map<string, number[]>();
  private tokenWindows = new Map<string, Array<{ ts: number; tokens: number }>>();
  private sessions = new Set<string>();
  private readonly maxEntries: number;

  constructor(maxEntries = 10_000) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  private now(): number {
    return Date.now();
  }

  private getEntry(key: string): StoredEntry | null {
    const e = this.kv.get(key);
    if (!e) return null;
    if (e.expiresAt !== null && e.expiresAt <= this.now()) {
      this.kv.delete(key);
      return null;
    }
    // Refresh Map insertion order for LRU eviction
    this.kv.delete(key);
    this.kv.set(key, e);
    return e;
  }

  private setEntry(key: string, entry: StoredEntry): void {
    if (this.kv.has(key)) {
      this.kv.delete(key);
    } else if (this.kv.size >= this.maxEntries) {
      const now = this.now();
      for (const [k, v] of this.kv.entries()) {
        if (v.expiresAt !== null && v.expiresAt <= now) {
          this.kv.delete(k);
        }
      }
      while (this.kv.size >= this.maxEntries) {
        const oldestKey = this.kv.keys().next().value;
        if (oldestKey === undefined) break;
        this.kv.delete(oldestKey);
        if (oldestKey.startsWith("session:")) {
          this.sessions.delete(oldestKey.slice("session:".length));
        }
      }
    }
    this.kv.set(key, entry);
  }

  async reserve(
    key: string,
    worstCase: number,
    ceiling: number,
    ttlSeconds = 172800
  ): Promise<ReserveResult> {
    if (!Number.isFinite(worstCase) || !Number.isFinite(ceiling)) {
      throw new RangeError("Non-finite counter argument");
    }
    const existing = this.getEntry(key);
    const current = typeof existing?.value === "number" ? existing.value : 0;
    const next = current + worstCase;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError("Numeric counter overflow in reserve");
    }
    if (next > ceiling) {
      return { ok: false, value: current, remaining: Math.max(0, ceiling - current) };
    }
    const expiresAt =
      existing?.expiresAt ?? (ttlSeconds > 0 ? this.now() + ttlSeconds * 1000 : null);
    this.setEntry(key, { value: next, expiresAt });
    return { ok: true, value: next, remaining: Math.max(0, ceiling - next) };
  }

  async refund(key: string, unused: number): Promise<number> {
    if (unused <= 0 || !Number.isFinite(unused)) return this.getInt(key);
    const existing = this.getEntry(key);
    if (!existing || typeof existing.value !== "number") return 0;
    const next = Math.max(0, existing.value - unused);
    this.setEntry(key, { value: next, expiresAt: existing.expiresAt });
    return next;
  }

  async getInt(key: string): Promise<number> {
    const e = this.getEntry(key);
    return typeof e?.value === "number" ? e.value : 0;
  }

  async incrBy(key: string, delta: number, ttlSeconds?: number): Promise<number> {
    if (!Number.isSafeInteger(delta)) {
      throw new RangeError("Delta must be a finite safe integer");
    }
    const e = this.getEntry(key);
    const current = typeof e?.value === "number" ? e.value : 0;
    const next = current + delta;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError("Numeric counter overflow in incrBy");
    }
    const expiresAt =
      e?.expiresAt ?? (ttlSeconds ? this.now() + ttlSeconds * 1000 : null);
    this.setEntry(key, { value: next, expiresAt });
    return next;
  }

  async getJson<T>(key: string): Promise<T | null> {
    const e = this.getEntry(key);
    return e ? (e.value as T) : null;
  }

  async setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds ? this.now() + ttlSeconds * 1000 : null;
    this.setEntry(key, { value, expiresAt });
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (this.getEntry(key) !== null) return false;
    this.setEntry(key, {
      value,
      expiresAt: ttlSeconds > 0 ? this.now() + ttlSeconds * 1000 : null
    });
    return true;
  }

  async del(key: string): Promise<void> {
    this.kv.delete(key);
  }

  async delByPrefix(prefix: string): Promise<number> {
    let removed = 0;
    for (const k of this.kv.keys()) {
      if (k.startsWith(prefix)) {
        this.kv.delete(k);
        removed++;
      }
    }
    return removed;
  }

  async checkSlidingWindow(
    key: string,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; count: number; retryAfterSeconds?: number }> {
    const now = this.now();
    const cutoff = now - windowSeconds * 1000;
    const list = (this.sliding.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length >= limit) {
      this.sliding.set(key, list);
      const oldest = list[0];
      const retryAfterSeconds =
        oldest !== undefined
          ? Math.max(1, Math.ceil((oldest + windowSeconds * 1000 - now) / 1000))
          : windowSeconds;
      return { allowed: false, count: list.length, retryAfterSeconds };
    }
    list.push(now);
    this.sliding.set(key, list);
    return { allowed: true, count: list.length };
  }

  async recordRollingTokens(
    key: string,
    tokens: number,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; total: number }> {
    const cutoff = this.now() - windowSeconds * 1000;
    const list = (this.tokenWindows.get(key) ?? []).filter((e) => e.ts > cutoff);
    const total = list.reduce((acc, e) => acc + e.tokens, 0);
    if (total + tokens > limit) {
      this.tokenWindows.set(key, list);
      return { allowed: false, total };
    }
    list.push({ ts: this.now(), tokens });
    this.tokenWindows.set(key, list);
    return { allowed: true, total: total + tokens };
  }

  async touchSession(
    sessionId: string,
    ttlDays: number,
    debounceSeconds: number
  ): Promise<boolean> {
    const existing = await this.getSessionMeta(sessionId);
    if (!existing) {
      await this.saveSessionMeta(defaultSessionMeta(sessionId));
    }
    const acquired = await this.setNx(`touch:${sessionId}`, "1", debounceSeconds);
    if (!acquired) return false;
    const meta = (await this.getSessionMeta(sessionId)) ?? defaultSessionMeta(sessionId);
    meta.last_active_at = new Date().toISOString();
    await this.setJson(`session:${sessionId}`, meta, ttlDays * 86400);
    for (const d of meta.documents) {
      const existingDoc = await this.getDocumentContent(sessionId, d.id || d.doc_id);
      if (existingDoc) {
        await this.saveDocumentContent(sessionId, existingDoc, ttlDays);
      }
    }
    this.sessions.add(sessionId);
    return true;
  }

  async getSessionMeta(sessionId: string): Promise<SessionMeta | null> {
    return this.getJson<SessionMeta>(`session:${sessionId}`);
  }

  async saveSessionMeta(meta: SessionMeta): Promise<void> {
    const ttlDays = getConfig().limits.session_advisory.ttl_days;
    this.sessions.add(meta.session_id);
    await this.setJson(`session:${meta.session_id}`, meta, ttlDays * 86400);
  }

  async deleteSessionMeta(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    await this.del(`session:${sessionId}`);
    await this.del(`touch:${sessionId}`);
    await this.delByPrefix(`doc:${sessionId}:`);
    await this.delByPrefix(`cache:${sessionId}:`);
  }

  async saveDocumentContent(
    sessionId: string,
    doc: StoredDocumentContent,
    ttlDays = getConfig().limits.session_advisory.ttl_days
  ): Promise<void> {
    const ttlSeconds = ttlDays * 86400;
    const baseKey = `doc:${sessionId}:${doc.id}`;
    await this.deleteDocumentContent(sessionId, doc.id);
    for (const entry of buildDocumentStorageEntries(baseKey, doc, ttlSeconds)) {
      await this.setJson(entry.key, entry.value, ttlSeconds);
    }
  }

  async getDocumentContent(sessionId: string, docId: string): Promise<StoredDocumentContent | null> {
    const baseKey = `doc:${sessionId}:${docId}`;
    const raw = await this.getJson<StoredDocumentContent | StoredDocumentManifest>(baseKey);
    if (!raw) return null;
    if (!isManifest(raw)) return raw;

    const pages: Record<string, string> = {};
    for (let i = 0; i < raw.parts; i++) {
      const part = await this.getJson<StoredDocumentPart>(`${baseKey}:part:${i}`);
      if (!part) return null;
      for (const [pageKey, chunk] of part.entries) {
        pages[pageKey] = (pages[pageKey] ?? "") + chunk;
      }
    }
    return {
      id: raw.id,
      title: raw.title,
      doc_hash: raw.doc_hash,
      page_count: raw.page_count,
      char_count: raw.char_count,
      pages,
      created_at: raw.created_at
    };
  }

  async deleteDocumentContent(sessionId: string, docId: string): Promise<void> {
    const baseKey = `doc:${sessionId}:${docId}`;
    const raw = await this.getJson<StoredDocumentContent | StoredDocumentManifest>(baseKey);
    await this.del(baseKey);
    if (isManifest(raw)) {
      for (let i = 0; i < raw.parts; i++) {
        await this.del(`${baseKey}:part:${i}`);
      }
    }
  }

  async listSessionIds(): Promise<string[]> {
    const active: string[] = [];
    for (const sid of this.sessions) {
      if (await this.getSessionMeta(sid)) active.push(sid);
    }
    return active;
  }
}

const LUA_RESERVE = `
local v = redis.call('INCRBY', KEYS[1], tonumber(ARGV[1]))
if v == tonumber(ARGV[1]) then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
end
if v > tonumber(ARGV[2]) then
  local reverted = redis.call('DECRBY', KEYS[1], tonumber(ARGV[1]))
  return {0, reverted}
end
return {1, v}
`;

const LUA_REFUND = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local amt = math.min(cur, tonumber(ARGV[1]))
if amt <= 0 then return cur end
return redis.call('DECRBY', KEYS[1], amt)
`;

export class UpstashStateStore implements StateStore {
  constructor(
    private url: string,
    private token: string
  ) {}

  private async cmd<T = unknown>(args: Array<string | number>): Promise<T> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(args)
    });
    if (!res.ok) {
      throw new Error(`Upstash Redis HTTP ${res.status}`);
    }
    const json = (await res.json()) as { result: T; error?: string };
    if (json.error) throw new Error(`Upstash Redis error: ${json.error}`);
    return json.result;
  }

  async reserve(
    key: string,
    worstCase: number,
    ceiling: number,
    ttlSeconds = 172800
  ): Promise<ReserveResult> {
    const [okFlag, val] = await this.cmd<[number, number]>([
      "EVAL",
      LUA_RESERVE,
      1,
      key,
      worstCase,
      ceiling,
      ttlSeconds
    ]);
    return {
      ok: okFlag === 1,
      value: Number(val),
      remaining: Math.max(0, ceiling - Number(val))
    };
  }

  async refund(key: string, unused: number): Promise<number> {
    if (unused <= 0) return this.getInt(key);
    const val = await this.cmd<number>(["EVAL", LUA_REFUND, 1, key, unused]);
    return Number(val);
  }

  async getInt(key: string): Promise<number> {
    const raw = await this.cmd<string | null>(["GET", key]);
    return raw ? Number(raw) : 0;
  }

  async incrBy(key: string, delta: number, ttlSeconds?: number): Promise<number> {
    if (!Number.isSafeInteger(delta)) {
      throw new RangeError("Delta must be a finite safe integer");
    }
    const v = await this.cmd<number>(["INCRBY", key, delta]);
    if (v === delta && ttlSeconds) {
      await this.cmd(["EXPIRE", key, ttlSeconds]);
    }
    return v;
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.cmd<string | null>(["GET", key]);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const body = JSON.stringify(value);
    if (ttlSeconds && ttlSeconds > 0) {
      await this.cmd(["SET", key, body, "EX", ttlSeconds]);
    } else {
      await this.cmd(["SET", key, body]);
    }
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.cmd<string | null>(["SET", key, value, "NX", "EX", ttlSeconds]);
    return res === "OK";
  }

  async del(key: string): Promise<void> {
    await this.cmd(["DEL", key]);
  }

  async delByPrefix(prefix: string): Promise<number> {
    let cursor = "0";
    let removed = 0;
    do {
      const [nextCursor, keys] = await this.cmd<[string, string[]]>([
        "SCAN",
        cursor,
        "MATCH",
        `${prefix}*`,
        "COUNT",
        100
      ]);
      cursor = nextCursor;
      if (keys.length > 0) {
        removed += await this.cmd<number>(["DEL", ...keys]);
      }
    } while (cursor !== "0");
    return removed;
  }

  async checkSlidingWindow(
    key: string,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; count: number; retryAfterSeconds?: number }> {
    const now = Date.now();
    const cutoff = now - windowSeconds * 1000;
    await this.cmd(["ZREMRANGEBYSCORE", key, "-inf", cutoff]);
    const count = await this.cmd<number>(["ZCARD", key]);
    if (count >= limit) {
      const oldest = await this.cmd<string[]>(["ZRANGE", key, 0, 0, "WITHSCORES"]);
      const oldestMs = oldest.length >= 2 ? Number(oldest[1]) : NaN;
      const retryAfterSeconds = Number.isFinite(oldestMs)
        ? Math.max(1, Math.ceil((oldestMs + windowSeconds * 1000 - now) / 1000))
        : windowSeconds;
      return { allowed: false, count, retryAfterSeconds };
    }
    await this.cmd(["ZADD", key, now, `${now}-${Math.random().toString(36).slice(2, 8)}`]);
    await this.cmd(["EXPIRE", key, windowSeconds + 10]);
    return { allowed: true, count: count + 1 };
  }

  async recordRollingTokens(
    key: string,
    tokens: number,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; total: number }> {
    const now = Date.now();
    const cutoff = now - windowSeconds * 1000;
    await this.cmd(["ZREMRANGEBYSCORE", key, "-inf", cutoff]);
    const members = await this.cmd<string[]>(["ZRANGE", key, 0, -1]);
    const total = members.reduce((sum, m) => {
      const [, tokStr] = m.split(":");
      return sum + (Number(tokStr) || 0);
    }, 0);
    if (total + tokens > limit) return { allowed: false, total };
    await this.cmd(["ZADD", key, now, `${now}-${Math.random().toString(36).slice(2, 7)}:${tokens}`]);
    await this.cmd(["EXPIRE", key, windowSeconds + 10]);
    return { allowed: true, total: total + tokens };
  }

  async touchSession(
    sessionId: string,
    ttlDays: number,
    debounceSeconds: number
  ): Promise<boolean> {
    const existing = await this.getSessionMeta(sessionId);
    if (!existing) {
      await this.saveSessionMeta(defaultSessionMeta(sessionId));
    }
    const acquired = await this.setNx(`touch:${sessionId}`, "1", debounceSeconds);
    if (!acquired) return false;
    const meta = (await this.getSessionMeta(sessionId)) ?? defaultSessionMeta(sessionId);
    meta.last_active_at = new Date().toISOString();
    await this.saveSessionMeta(meta);
    const ttlSeconds = ttlDays * 86400;
    for (const d of meta.documents) {
      const baseKey = `doc:${sessionId}:${d.id || d.doc_id}`;
      await this.cmd(["EXPIRE", baseKey, ttlSeconds]).catch(() => null);
      const manifest = await this.getJson<StoredDocumentContent | StoredDocumentManifest>(baseKey);
      if (isManifest(manifest)) {
        for (let i = 0; i < manifest.parts; i++) {
          await this.cmd(["EXPIRE", `${baseKey}:part:${i}`, ttlSeconds]).catch(() => null);
        }
      }
    }
    return true;
  }

  async getSessionMeta(sessionId: string): Promise<SessionMeta | null> {
    return this.getJson<SessionMeta>(`session:${sessionId}`);
  }

  async saveSessionMeta(meta: SessionMeta): Promise<void> {
    const ttlDays = getConfig().limits.session_advisory.ttl_days;
    await this.setJson(`session:${meta.session_id}`, meta, ttlDays * 86400);
    await this.cmd(["SADD", "sessions:index", meta.session_id]);
  }

  async deleteSessionMeta(sessionId: string): Promise<void> {
    await this.del(`session:${sessionId}`);
    await this.del(`touch:${sessionId}`);
    await this.cmd(["SREM", "sessions:index", sessionId]);
    await this.delByPrefix(`doc:${sessionId}:`);
    await this.delByPrefix(`cache:${sessionId}:`);
  }

  async saveDocumentContent(
    sessionId: string,
    doc: StoredDocumentContent,
    ttlDays = getConfig().limits.session_advisory.ttl_days
  ): Promise<void> {
    const ttlSeconds = ttlDays * 86400;
    const baseKey = `doc:${sessionId}:${doc.id}`;
    await this.deleteDocumentContent(sessionId, doc.id);
    for (const entry of buildDocumentStorageEntries(baseKey, doc, ttlSeconds)) {
      await this.setJson(entry.key, entry.value, ttlSeconds);
    }
  }

  async getDocumentContent(sessionId: string, docId: string): Promise<StoredDocumentContent | null> {
    const baseKey = `doc:${sessionId}:${docId}`;
    const raw = await this.getJson<StoredDocumentContent | StoredDocumentManifest>(baseKey);
    if (!raw) return null;
    if (!isManifest(raw)) return raw;

    const pages: Record<string, string> = {};
    for (let i = 0; i < raw.parts; i++) {
      const part = await this.getJson<StoredDocumentPart>(`${baseKey}:part:${i}`);
      if (!part) return null;
      for (const [pageKey, chunk] of part.entries) {
        pages[pageKey] = (pages[pageKey] ?? "") + chunk;
      }
    }
    return {
      id: raw.id,
      title: raw.title,
      doc_hash: raw.doc_hash,
      page_count: raw.page_count,
      char_count: raw.char_count,
      pages,
      created_at: raw.created_at
    };
  }

  async deleteDocumentContent(sessionId: string, docId: string): Promise<void> {
    const baseKey = `doc:${sessionId}:${docId}`;
    const raw = await this.getJson<StoredDocumentContent | StoredDocumentManifest>(baseKey);
    const keys = [baseKey];
    if (isManifest(raw)) {
      for (let i = 0; i < raw.parts; i++) {
        keys.push(`${baseKey}:part:${i}`);
      }
    }
    await this.cmd(["DEL", ...keys]);
  }

  async listSessionIds(): Promise<string[]> {
    const ids = await this.cmd<string[]>(["SMEMBERS", "sessions:index"]);
    const active: string[] = [];
    for (const id of ids) {
      if (await this.getSessionMeta(id)) {
        active.push(id);
      } else {
        await this.cmd(["SREM", "sessions:index", id]);
      }
    }
    return active;
  }
}
