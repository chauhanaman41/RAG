import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildQueryCacheKey,
  MAX_WORKSPACE_CHARS,
  sanitizeErrorMessage,
  sha256Hex,
  type SSEEvent
} from "@inkwell/core";
import { MemoryStateStore, ProviderRouter, runUnifiedIngest, type LLMClient } from "@inkwell/providers";
import { PROMPT_VERSION } from "../packages/providers/src/pipeline/query";
import { GET as getNotebook, DELETE as deleteNotebook } from "../apps/web/src/app/api/notebook/route";
import { POST as postIngest } from "../apps/web/src/app/api/ingest/route";
import { GET as getProviders } from "../apps/web/src/app/api/providers/route";
import { POST as postQuery } from "../apps/web/src/app/api/query/route";
import { GET as runCronPurge } from "../apps/web/src/app/api/cron/purge/route";
import {
  GET as getWorkspaces,
  POST as createWorkspace,
  PATCH as patchWorkspace,
  DELETE as deleteWorkspace
} from "../apps/web/src/app/api/workspaces/route";

function cookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0]! : "";
}

describe("Next.js API contract, unified ingest, Redis persistence, 300k cap & purge", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret-32chars-minimum");
    vi.stubEnv("SESSION_SECRET", "test-session-secret-32chars-minimum");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000");
    globalThis.__inkwellRouter = new ProviderRouter({
      state: new MemoryStateStore()
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalThis.__inkwellRouter = undefined;
  });

  it("blocks EEA/UK/CH geo requests and cross-origin CSRF mutations", async () => {
    const geoRes = await getNotebook(
      new Request("http://localhost:3000/api/notebook", {
        headers: { "x-vercel-ip-country": "FR" }
      })
    );
    expect(geoRes.status).toBe(451);

    const csrfRes = await createWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "POST",
        headers: {
          origin: "https://attacker.example",
          "content-type": "application/json"
        },
        body: JSON.stringify({ name: "Evil" })
      })
    );
    expect(csrfRes.status).toBe(403);
  });

  it("handles unified ingest, deduplication, 300k char cap, workspace attach/detach, consistent server counts & Delete my data", async () => {
    const nbRes = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    expect(nbRes.status).toBe(200);
    const cookie = cookieFrom(nbRes);
    expect(cookie).toContain("inkwell_sid=");

    const page1 = "Solar microgrids achieved 99.4% uptime.";
    const page2 = "Battery efficiency reached 91.5%.";
    const fullText = `${page1}\n\n${page2}`;

    const ingestRes = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Solar Study.pdf",
          workspace_id: "default",
          text: fullText,
          page_count: 2,
          pages: { "1": page1, "2": page2 },
          source_type: "pdf"
        })
      })
    );
    expect(ingestRes.status).toBe(201);
    const ingJson = (await ingestRes.json()) as {
      ok: boolean;
      deduplicated: boolean;
      document: { id: string; title: string; doc_hash: string; page_count: number; char_count: number };
    };
    expect(ingJson.ok).toBe(true);
    expect(ingJson.deduplicated).toBe(false);
    expect(ingJson.document.title).toBe("Solar Study");
    expect(ingJson.document.page_count).toBe(2);
    expect(ingJson.document.char_count).toBe(fullText.length);
    expect(ingJson.document.doc_hash).toBe(await sha256Hex(fullText));

    // Duplicate paste returns deduplicated: true without storing a second doc
    const dupRes = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Solar Study Copy",
          workspace_id: "default",
          text: fullText,
          page_count: 2,
          pages: { "1": page1, "2": page2 },
          source_type: "pdf"
        })
      })
    );
    expect(dupRes.status).toBe(200);
    const dupJson = (await dupRes.json()) as { deduplicated: boolean; message: string };
    expect(dupJson.deduplicated).toBe(true);
    expect(dupJson.message).toContain("Already uploaded");

    // Exceeding ~300k workspace cap fails cleanly with 413
    const overCapText = "x".repeat(MAX_WORKSPACE_CHARS + 50);
    const overCapRes = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Too Large Doc",
          workspace_id: "default",
          text: overCapText,
          source_type: "txt"
        })
      })
    );
    expect(overCapRes.status).toBe(413);
    const overJson = (await overCapRes.json()) as { error: string };
    expect(overJson.error).toContain("300,000");

    // Second workspace attach/detach lifecycle
    const wsRes = await createWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "Lab Review" })
      })
    );
    expect(wsRes.status).toBe(201);
    const { workspace: ws2 } = (await wsRes.json()) as { workspace: { id: string } };

    const attachRes = await patchWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          action: "attach",
          workspace_id: ws2.id,
          doc_hash: ingJson.document.doc_hash
        })
      })
    );
    expect(attachRes.status).toBe(200);

    // Detach from default workspace: doc stays because ws2 holds it
    const detachDefault = await patchWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          action: "detach",
          workspace_id: "default",
          doc_id: ingJson.document.id
        })
      })
    );
    const detachJson = (await detachDefault.json()) as { deleted: number };
    expect(detachJson.deleted).toBe(0);

    // Verify status counts in /api/notebook match metadata query output from /api/query
    const syncedNb = (await (await getNotebook(new Request("http://localhost:3000/api/notebook", { headers: { cookie } }))).json()) as {
      workspace_stats: Record<string, { doc_count: number; char_count: number }>;
    };
    expect(syncedNb.workspace_stats.default).toEqual({ doc_count: 0, char_count: 0 });
    expect(syncedNb.workspace_stats[ws2.id]).toEqual({ doc_count: 1, char_count: fullText.length });

    const qRes = await postQuery(
      new Request("http://localhost:3000/api/query", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ q: "List the uploaded documents", workspace: ws2.id })
      })
    );
    const qSse = await qRes.text();
    expect(qSse).toContain("Solar Study");
    expect(qSse).toContain("2 pages");

    await deleteWorkspace(
      new Request(`http://localhost:3000/api/workspaces?workspace_id=${ws2.id}`, {
        method: "DELETE",
        headers: { cookie }
      })
    );
    const listWsAfter = await getWorkspaces(
      new Request("http://localhost:3000/api/workspaces", { headers: { cookie } })
    );
    const wsListJson = (await listWsAfter.json()) as { workspaces: Array<{ id: string }> };
    expect(wsListJson.workspaces.length).toBe(1);

    const delAll = await deleteNotebook(
      new Request("http://localhost:3000/api/notebook", {
        method: "DELETE",
        headers: { cookie }
      })
    );
    expect(delAll.status).toBe(204);
  });

  it("exposes only Gemini/Groq/Upstash/Vercel in /api/providers and purges >7-day expired Redis sessions", async () => {
    const pubRes = await getProviders(new Request("http://localhost:3000/api/providers"));
    const pubJson = (await pubRes.json()) as {
      groq_tpd?: unknown;
      configured?: Record<string, unknown>;
      providers: Array<{ id: string }>;
      privacy_notices: { all_modes: string; inference: string };
    };
    expect(pubJson.groq_tpd).toBeUndefined();
    expect(pubJson.configured).toBeDefined();
    expect(pubJson.providers.map((p) => p.id).sort()).toEqual(["gemini", "groq", "upstash", "vercel"]);
    expect(`${pubJson.privacy_notices.all_modes} ${pubJson.privacy_notices.inference}`).not.toMatch(
      /qdrant|cloudflare|jina|cohere/i
    );

    const router = globalThis.__inkwellRouter!;
    const eightDaysAgo = new Date(Date.now() - 8 * 86400 * 1000).toISOString();
    const oneDayAgo = new Date(Date.now() - 1 * 86400 * 1000).toISOString();

    await router.state.saveSessionMeta({
      session_id: "stale_sess",
      created_at: eightDaysAgo,
      last_active_at: eightDaysAgo,
      workspaces: [],
      documents: [],
      chunk_version: 1
    });
    await router.state.saveDocumentContent("stale_sess", {
      id: "doc_stale",
      title: "Stale Doc",
      doc_hash: "a".repeat(64),
      page_count: 1,
      char_count: 5,
      pages: { "1": "stale" },
      created_at: eightDaysAgo
    });
    await router.state.saveSessionMeta({
      session_id: "active_sess",
      created_at: oneDayAgo,
      last_active_at: oneDayAgo,
      workspaces: [],
      documents: [],
      chunk_version: 1
    });

    const unauthCron = await runCronPurge(new Request("http://localhost:3000/api/cron/purge"));
    expect(unauthCron.status).toBe(401);

    const cronRes = await runCronPurge(
      new Request("http://localhost:3000/api/cron/purge", {
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }
      })
    );
    expect(cronRes.status).toBe(200);
    const cronJson = (await cronRes.json()) as { ok: boolean; purged_sessions: number };
    expect(cronJson.ok).toBe(true);
    expect(cronJson.purged_sessions).toBe(1);
    expect(await router.state.getSessionMeta("stale_sess")).toBeNull();
    expect(await router.state.getDocumentContent("stale_sess", "doc_stale")).toBeNull();
    expect(await router.state.getSessionMeta("active_sess")).not.toBeNull();
  });

  it("never leaks secrets in /api/providers, error sanitizers, or .env.example", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "gQAAAAAAfakeUpstashToken12345");
    vi.stubEnv("GEMINI_API_KEY", "AQ.Ab8fakeGeminiKey12345");
    vi.stubEnv("GROQ_API_KEY", "gsk_fakeGroqKey12345");

    const pubText = await (await getProviders(new Request("http://localhost:3000/api/providers"))).text();
    const ownerText = await (
      await getProviders(
        new Request("http://localhost:3000/api/providers", {
          headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }
        })
      )
    ).text();

    for (const secret of [
      process.env.UPSTASH_REDIS_REST_TOKEN,
      process.env.GEMINI_API_KEY,
      process.env.GROQ_API_KEY,
      process.env.CRON_SECRET!
    ]) {
      expect(pubText).not.toContain(secret);
      expect(ownerText).not.toContain(secret);
    }

    const scrubbed = sanitizeErrorMessage(
      new Error("Fetch failed at https://secret.upstash.io with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def and gsk_123456")
    );
    expect(scrubbed).not.toContain("https://secret.upstash.io");
    expect(scrubbed).not.toContain("gsk_");

    const envExample = fs.readFileSync(path.resolve(process.cwd(), ".env.example"), "utf8");
    expect(envExample).not.toMatch(/cfut_|gsk_|AQ\.|gQAAA|eyJhbGci/);
  });

  it("enforces W5 cache lifecycle across ask, hit, delete/re-upload, second doc, Delete my data, and session isolation", async () => {
    let llmCalls = 0;
    const mockGemini: LLMClient = {
      id: "gemini",
      model: "gemini-2.5-flash",
      async *streamChat(opts) {
        llmCalls += 1;
        const prompt = [...opts.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        const uptimeMatch = prompt.match(/(\d+\.\d+%)/);
        const pct = uptimeMatch ? uptimeMatch[1] : "unknown";
        const hasBattery = prompt.includes("Battery Report");
        const titleMatch = prompt.match(/<document title="([^"]+)"/);
        const docTitle = titleMatch ? titleMatch[1] : "Solar Study";
        yield {
          delta: JSON.stringify({
            found: true,
            answer: `Reported ${pct}${hasBattery ? " with battery data" : ""} [1].`,
            citations: [{ doc: docTitle, page: 1 }],
            visual: null
          })
        };
        yield {
          done: true,
          usage: { input_tokens: 100, output_tokens: 20, reasoning_tokens: 0 }
        };
      }
    };

    const state = new MemoryStateStore();
    globalThis.__inkwellRouter = new ProviderRouter({
      state,
      llms: { gemini: mockGemini }
    });

    const parseSse = (raw: string): SSEEvent[] =>
      raw
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)) as SSEEvent);

    const ask = async (cookie: string, q: string) => {
      const res = await postQuery(
        new Request("http://localhost:3000/api/query", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ q, workspace: "default" })
        })
      );
      expect(res.status).toBe(200);
      const events = parseSse(await res.text());
      const done = events.find((e) => e.type === "done");
      const answer = events
        .filter((e): e is Extract<SSEEvent, { type: "answer.delta" }> => e.type === "answer.delta")
        .map((e) => e.delta)
        .join("");
      return { events, done: done?.type === "done" ? done : null, answer };
    };

    // Session A setup
    const nbA = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookieA = cookieFrom(nbA);
    const { session_id: sessIdA } = (await nbA.json()) as { session_id: string };

    const ing1 = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Solar Study.pdf",
          workspace_id: "default",
          page_count: 1,
          pages: { "1": "Solar microgrids achieved 99.4% uptime." },
          source_type: "pdf"
        })
      })
    );
    expect(ing1.status).toBe(201);
    const doc1Id = ((await ing1.json()) as { document: { id: string } }).document.id;

    // 1. First ask -> miss (calls = 1)
    const r1 = await ask(cookieA, "What uptime did solar achieve?");
    expect(r1.done?.cache_hit).toBe(false);
    expect(r1.answer).toContain("99.4%");
    expect(llmCalls).toBe(1);

    // 2. Repeat ask -> hit (calls still 1)
    const r2 = await ask(cookieA, "  what  uptime did solar achieve? ");
    expect(r2.done?.cache_hit).toBe(true);
    expect(r2.answer).toContain("99.4%");
    expect(llmCalls).toBe(1);

    // 3. Delete doc -> re-upload modified content with same title -> miss & recomputes (calls = 2)
    const delDoc = await deleteNotebook(
      new Request(`http://localhost:3000/api/notebook?doc_id=${encodeURIComponent(doc1Id)}`, {
        method: "DELETE",
        headers: { cookie: cookieA }
      })
    );
    expect(delDoc.status).toBe(204);

    const ing1b = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Solar Study.pdf",
          workspace_id: "default",
          page_count: 1,
          pages: { "1": "Solar microgrids achieved 97.1% uptime." },
          source_type: "pdf"
        })
      })
    );
    expect(ing1b.status).toBe(201);

    const r3 = await ask(cookieA, "What uptime did solar achieve?");
    expect(r3.done?.cache_hit).toBe(false);
    expect(r3.answer).toContain("97.1%");
    expect(llmCalls).toBe(2);

    // 4. Repeat ask on updated doc -> hit (calls still 2)
    const r4 = await ask(cookieA, "What uptime did solar achieve?");
    expect(r4.done?.cache_hit).toBe(true);
    expect(llmCalls).toBe(2);

    // 5. Add a 2nd doc -> cache miss & recomputes with both docs (calls = 3)
    const ing2 = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Battery Report.pdf",
          workspace_id: "default",
          page_count: 1,
          pages: { "1": "Storage banks held 95.0% capacity." },
          source_type: "pdf"
        })
      })
    );
    expect(ing2.status).toBe(201);

    const r5 = await ask(cookieA, "What uptime did solar achieve?");
    expect(r5.done?.cache_hit).toBe(false);
    expect(r5.answer).toContain("with battery data");
    expect(llmCalls).toBe(3);

    // 6. Second session cookie with identical docs & question -> must NOT hit Session A's cache (calls = 4)
    const nbB = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookieB = cookieFrom(nbB);
    expect(cookieB).not.toBe(cookieA);

    await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie: cookieB, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Solar Study.pdf",
          workspace_id: "default",
          page_count: 1,
          pages: { "1": "Solar microgrids achieved 97.1% uptime." },
          source_type: "pdf"
        })
      })
    );
    await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie: cookieB, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Battery Report.pdf",
          workspace_id: "default",
          page_count: 1,
          pages: { "1": "Storage banks held 95.0% capacity." },
          source_type: "pdf"
        })
      })
    );
    const rB = await ask(cookieB, "What uptime did solar achieve?");
    expect(rB.done?.cache_hit).toBe(false);
    expect(llmCalls).toBe(4);

    // 7. "Delete my data" clears session metadata, docs, and all Session A cache keys
    const wipeA = await deleteNotebook(
      new Request("http://localhost:3000/api/notebook", {
        method: "DELETE",
        headers: { cookie: cookieA }
      })
    );
    expect(wipeA.status).toBe(204);
    expect(await state.getSessionMeta(sessIdA)).toBeNull();
    // Re-checking empty ask with old cookie creates fresh empty session (0 docs, 0 LLM calls)
    const rAfterWipe = await ask(cookieA, "What uptime did solar achieve?");
    expect(rAfterWipe.done?.answerable).toBe("no");
    expect(rAfterWipe.done?.cache_hit).toBe(false);
    expect(llmCalls).toBe(4);
    // And deleting Session A's cache prefix removes 0 remaining keys (already wiped)
    expect(await state.delByPrefix(`cache:${sessIdA}:`)).toBe(0);
  });

  it("enforces W6 production safety: 503 on VERCEL without Redis or 32+ char SESSION_SECRET, local fallback without VERCEL, and cookie tamper/isolation guards", async () => {
    // 1. On VERCEL without Redis or valid SESSION_SECRET -> 503 "Storage not configured" + providers booleans
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    vi.stubEnv("SESSION_SECRET", "");
    globalThis.__inkwellRouter = undefined;

    const nbMissing = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    expect(nbMissing.status).toBe(503);
    const nbMissingJson = (await nbMissing.json()) as { error?: string };
    expect(nbMissingJson.error).toMatch(/Storage not configured/i);

    const ingMissing = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "A.txt", workspace_id: "default", text: "hello" })
      })
    );
    expect(ingMissing.status).toBe(503);

    const qMissing = await postQuery(
      new Request("http://localhost:3000/api/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q: "hello", workspace: "default" })
      })
    );
    expect(qMissing.status).toBe(503);

    const provMissing = (await (await getProviders(new Request("http://localhost:3000/api/providers"))).json()) as {
      configured?: { storage?: boolean; session_secret?: boolean };
    };
    expect(provMissing.configured?.storage).toBe(false);
    expect(provMissing.configured?.session_secret).toBe(false);

    // Short (<32 chars) SESSION_SECRET on VERCEL must also fail closed even with a MemoryStateStore test router
    vi.stubEnv("SESSION_SECRET", "too-short-secret");
    globalThis.__inkwellRouter = new ProviderRouter({ state: new MemoryStateStore() });
    const nbShortSecret = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    expect(nbShortSecret.status).toBe(503);
    const provShort = (await (await getProviders(new Request("http://localhost:3000/api/providers"))).json()) as {
      configured?: { session_secret?: boolean };
    };
    expect(provShort.configured?.session_secret).toBe(false);

    // 2. Non-VERCEL local dev/test without Redis or SESSION_SECRET stays 200 (never breaks local E2E/CI)
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("SESSION_SECRET", "");
    globalThis.__inkwellRouter = undefined;

    const nbLocalA = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    expect(nbLocalA.status).toBe(200);
    const cookieA = cookieFrom(nbLocalA);
    expect(cookieA).toContain("inkwell_sid=");

    await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Secret Note.txt",
          workspace_id: "default",
          text: "Private session A text"
        })
      })
    );

    // Tampered cookie must not access Session A's workspace (receives a new session cookie with 0 docs)
    const tamperedCookie = `${cookieA.slice(0, -4)}${cookieA.endsWith("0000") ? "1111" : "0000"}`;
    const nbTampered = await getNotebook(
      new Request("http://localhost:3000/api/notebook", {
        headers: { cookie: tamperedCookie }
      })
    );
    expect(nbTampered.status).toBe(200);
    const nbTamperedJson = (await nbTampered.json()) as { documents: unknown[]; session_id: string };
    expect(nbTamperedJson.documents.length).toBe(0);
    expect(cookieFrom(nbTampered)).toContain("inkwell_sid=");

    // Independent Session B cannot see Session A's documents
    const nbB = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const nbBJson = (await nbB.json()) as { documents: unknown[] };
    expect(nbBJson.documents.length).toBe(0);
  });

  it("enforces W10 rate limits with explicit retry wait times while isolating non-Vercel local sessions without x-real-ip", async () => {
    // 1. Same Vercel client IP hits 429 on 11th unique upload with explicit retry wait duration in message
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://mock.upstash.io");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "mock-upstash-token-for-test");
    vi.stubEnv("SESSION_SECRET", "test-session-secret-32chars-minimum");

    const store = new MemoryStateStore();
    const persistent = {
      reserve: store.reserve.bind(store),
      refund: store.refund.bind(store),
      getInt: store.getInt.bind(store),
      incrBy: store.incrBy.bind(store),
      getJson: store.getJson.bind(store),
      setJson: store.setJson.bind(store),
      setNx: store.setNx.bind(store),
      del: store.del.bind(store),
      delByPrefix: store.delByPrefix.bind(store),
      checkSlidingWindow: store.checkSlidingWindow.bind(store),
      recordRollingTokens: store.recordRollingTokens.bind(store),
      touchSession: store.touchSession.bind(store),
      getSessionMeta: store.getSessionMeta.bind(store),
      saveSessionMeta: store.saveSessionMeta.bind(store),
      deleteSessionMeta: store.deleteSessionMeta.bind(store),
      saveDocumentContent: store.saveDocumentContent.bind(store),
      getDocumentContent: store.getDocumentContent.bind(store),
      deleteDocumentContent: store.deleteDocumentContent.bind(store),
      listSessionIds: store.listSessionIds.bind(store)
    };
    globalThis.__inkwellRouter = new ProviderRouter({ state: persistent });

    const s1 = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookie1 = cookieFrom(s1);
    for (let i = 1; i <= 10; i++) {
      const okRes = await postIngest(
        new Request("http://localhost:3000/api/ingest", {
          method: "POST",
          headers: { cookie: cookie1, "content-type": "application/json", "x-real-ip": "203.0.113.10" },
          body: JSON.stringify({
            title: `doc_${i}.txt`,
            workspace_id: "default",
            text: `Unique document payload number ${i}.`
          })
        })
      );
      expect(okRes.status).toBe(201);
    }

    // Different session cookie, SAME x-real-ip on Vercel must still be rate-limited (429 with retry wait time)
    const s2 = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookie2 = cookieFrom(s2);
    const blockedRes = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie: cookie2, "content-type": "application/json", "x-real-ip": "203.0.113.10" },
        body: JSON.stringify({
          title: "doc_11.txt",
          workspace_id: "default",
          text: "Unique document payload number 11."
        })
      })
    );
    expect(blockedRes.status).toBe(429);
    const blockedJson = (await blockedRes.json()) as { message?: string; error?: string };
    const blockedMsg = blockedJson.message || blockedJson.error || "";
    expect(blockedMsg).toMatch(/try again in ~?\d+\s*(second|minute)/i);

    // 2. Query rate limit (10/min) also includes explicit retry-after seconds
    for (let i = 1; i <= 10; i++) {
      const qOk = await postQuery(
        new Request("http://localhost:3000/api/query", {
          method: "POST",
          headers: { cookie: cookie1, "content-type": "application/json", "x-real-ip": "203.0.113.10" },
          body: JSON.stringify({ q: "List documents", workspace: "default" })
        })
      );
      await qOk.text();
    }
    const qBlocked = await postQuery(
      new Request("http://localhost:3000/api/query", {
        method: "POST",
        headers: { cookie: cookie1, "content-type": "application/json", "x-real-ip": "203.0.113.10" },
        body: JSON.stringify({ q: "List documents", workspace: "default" })
      })
    );
    const qSse = await qBlocked.text();
    expect(qSse).toContain("RATE_LIMITED");
    expect(qSse).toMatch(/try again in ~?\d+\s*second/i);

    // 3. Non-VERCEL local sessions without x-real-ip (like repeated Playwright E2E runs) do not poison each other
    vi.stubEnv("VERCEL", "");
    const localState = new MemoryStateStore();
    globalThis.__inkwellRouter = new ProviderRouter({ state: localState });

    const localA = cookieFrom(await getNotebook(new Request("http://localhost:3000/api/notebook")));
    for (let i = 1; i <= 8; i++) {
      const r = await postIngest(
        new Request("http://localhost:3000/api/ingest", {
          method: "POST",
          headers: { cookie: localA, "content-type": "application/json" },
          body: JSON.stringify({ title: `e2e_a_${i}.txt`, workspace_id: "default", text: `Run A ${i}` })
        })
      );
      expect(r.status).toBe(201);
    }

    const localB = cookieFrom(await getNotebook(new Request("http://localhost:3000/api/notebook")));
    for (let i = 1; i <= 8; i++) {
      const r = await postIngest(
        new Request("http://localhost:3000/api/ingest", {
          method: "POST",
          headers: { cookie: localB, "content-type": "application/json" },
          body: JSON.stringify({ title: `e2e_b_${i}.txt`, workspace_id: "default", text: `Run B ${i}` })
        })
      );
      expect(r.status).toBe(201);
    }
    expect(store).toBeDefined();
  });

  it("W11: keeps workspace_stats accurate across 2 workspaces when switching, attaching, and detaching", async () => {
    const nb = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookie = cookieFrom(nb);

    // Create second workspace
    const wsRes = await createWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ action: "create", name: "Research" })
      })
    );
    expect(wsRes.status).toBe(201);
    const { workspace: ws2 } = (await wsRes.json()) as { workspace: { id: string } };

    // Upload Doc A to default (10 chars) and Doc B to ws2 (20 chars)
    await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ title: "A.txt", workspace_id: "default", text: "1234567890" })
      })
    );
    await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ title: "B.txt", workspace_id: ws2.id, text: "12345678901234567890" })
      })
    );

    // Attach Doc A (10 chars) to ws2 as well -> workspace_stats[ws2] becomes 30, while total_chars stays deduplicated at 30 (not 40)
    await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ title: "A.txt", workspace_id: ws2.id, text: "1234567890" })
      })
    );

    const synced = (await (
      await getNotebook(new Request("http://localhost:3000/api/notebook", { headers: { cookie } }))
    ).json()) as {
      total_chars: number;
      workspace_stats: Record<string, { doc_count: number; char_count: number }>;
    };
    expect(synced.workspace_stats.default).toEqual({ doc_count: 1, char_count: 10 });
    expect(synced.workspace_stats[ws2.id]).toEqual({ doc_count: 2, char_count: 30 });
    expect(synced.total_chars).toBe(30);
  });

  it("W9: propagates AbortSignal from POST /api/query to LLM, stops within 1s, and skips cache write", async () => {
    let sawAbort = false;
    const slowGemini: LLMClient = {
      id: "gemini",
      model: "gemini-2.5-flash",
      async *streamChat(opts) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 4_000);
          if (opts.signal) {
            if (opts.signal.aborted) {
              clearTimeout(timer);
              sawAbort = true;
              reject(new DOMException("Aborted", "AbortError"));
              return;
            }
            opts.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                sawAbort = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true }
            );
          }
        });
        yield {
          delta: JSON.stringify({
            found: true,
            answer: "Slow answer [1].",
            citations: [{ doc: "SlowDoc", page: 1 }],
            visual: null
          })
        };
        yield { done: true, usage: { input_tokens: 10, output_tokens: 10, reasoning_tokens: 0 } };
      }
    };

    const state = new MemoryStateStore();
    const router = new ProviderRouter({ state, llms: { gemini: slowGemini } });
    globalThis.__inkwellRouter = router;

    const nb = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookie = cookieFrom(nb);
    const { session_id: sessId } = (await nb.json()) as { session_id: string };
    await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ title: "SlowDoc.txt", workspace_id: "default", text: "Slow doc content." })
      })
    );

    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort("client-cancelled"), 40);

    const res = await postQuery(
      new Request("http://localhost:3000/api/query", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ q: "Summarize slow doc", workspace: "default" }),
        signal: ac.signal
      })
    );
    await res.text().catch(() => {});
    const elapsedMs = Date.now() - started;

    expect(sawAbort).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(router.isCircuitOpen("llm:gemini")).toBe(false);
    expect(await state.delByPrefix(`cache:${sessId}:`)).toBe(0);
  });

  it("rejects empty and whitespace-only uploads on POST /api/ingest and runUnifiedIngest without storing anything", async () => {
    const store = new MemoryStateStore();
    const router = new ProviderRouter({ state: store });
    globalThis.__inkwellRouter = router;

    const nb = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookie = cookieFrom(nb);
    const { session_id: sessId } = (await nb.json()) as { session_id: string };

    for (const payload of [
      { title: "empty.txt", workspace_id: "default", text: "", source_type: "txt" },
      { title: "whitespace.txt", workspace_id: "default", text: "   \n\t  ", source_type: "txt" },
      { title: "empty-pages.pdf", workspace_id: "default", pages: { "1": "  \n " }, page_count: 1, source_type: "pdf" }
    ]) {
      const res = await postIngest(
        new Request("http://localhost:3000/api/ingest", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify(payload)
        })
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toMatch(/invalid ingest payload/i);
    }

    const directEmpty = await runUnifiedIngest({
      router,
      sessionId: sessId,
      ip: "127.0.0.1",
      input: { title: "blank.txt", workspace_id: "default", text: "   \n\t  ", source_type: "txt" }
    });
    expect(directEmpty.ok).toBe(false);
    expect(directEmpty.status).toBe(400);
    expect(directEmpty.message).toMatch(/No readable text found/i);

    const meta = await store.getSessionMeta(sessId);
    expect(meta?.documents ?? []).toEqual([]);
    expect(await store.delByPrefix(`doc:${sessId}:`)).toBe(0);
  });

  it("removes all multi-part Redis keys and invalidates answer cache (and cache key) on per-document delete", async () => {
    let llmCalls = 0;
    const mockGemini: LLMClient = {
      id: "gemini",
      model: "gemini-2.5-flash",
      async *streamChat() {
        llmCalls += 1;
        yield {
          delta: JSON.stringify({
            found: true,
            answer: `Answer call #${llmCalls} [1].`,
            citations: [{ doc: "Kept Note", page: 1 }],
            visual: null
          })
        };
        yield { done: true, usage: { input_tokens: 50, output_tokens: 15, reasoning_tokens: 0 } };
      }
    };

    const store = new MemoryStateStore();
    globalThis.__inkwellRouter = new ProviderRouter({ state: store, llms: { gemini: mockGemini } });

    const nb = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookie = cookieFrom(nb);
    const { session_id: sessId } = (await nb.json()) as { session_id: string };

    // Upload kept doc + large multi-part Devanagari doc (>750 KB JSON -> manifest + :part:0 + :part:1)
    const keptIng = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Kept Note.txt",
          workspace_id: "default",
          page_count: 1,
          pages: { "1": "Kept note content for verification." },
          source_type: "txt"
        })
      })
    );
    expect(keptIng.status).toBe(201);
    const keptDoc = ((await keptIng.json()) as { document: { id: string; doc_hash: string } }).document;

    const largeText = "क".repeat(295_000);
    const largeIng = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Large Indic.txt",
          workspace_id: "default",
          page_count: 1,
          pages: { "1": largeText },
          source_type: "txt"
        })
      })
    );
    expect(largeIng.status).toBe(201);
    const largeDoc = ((await largeIng.json()) as { document: { id: string; doc_hash: string } }).document;

    const baseKey = `doc:${sessId}:${largeDoc.id}`;
    const manifest = await store.getJson<{ parts?: number }>(baseKey);
    expect(manifest?.parts).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < (manifest?.parts ?? 0); i++) {
      expect(await store.getJson(`${baseKey}:part:${i}`)).not.toBeNull();
    }

    const sessionBefore = (await store.getSessionMeta(sessId))!;
    const cacheKeyBefore = await buildQueryCacheKey({
      sessionId: sessId,
      workspaceId: "default",
      docIds: [keptDoc.id, largeDoc.id],
      docHashes: [keptDoc.doc_hash, largeDoc.doc_hash],
      chunkVersionHash: String(sessionBefore.chunk_version),
      llm: "gemini-2.5-flash",
      promptVersion: PROMPT_VERSION,
      question: "What is in the kept note?"
    });

    // Populate and hit cache before delete
    const q1 = await postQuery(
      new Request("http://localhost:3000/api/query", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ q: "What is in the kept note?", workspace: "default" })
      })
    );
    expect(await q1.text()).toContain('"cache_hit":false');
    expect(await store.getJson(cacheKeyBefore)).not.toBeNull();

    const q2 = await postQuery(
      new Request("http://localhost:3000/api/query", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ q: "What is in the kept note?", workspace: "default" })
      })
    );
    expect(await q2.text()).toContain('"cache_hit":true');
    expect(llmCalls).toBe(1);

    // Per-document delete of the multi-part document
    const delRes = await deleteNotebook(
      new Request(`http://localhost:3000/api/notebook?doc_id=${encodeURIComponent(largeDoc.id)}`, {
        method: "DELETE",
        headers: { cookie }
      })
    );
    expect(delRes.status).toBe(204);

    // Base key and every part key of deleted doc are removed; kept doc remains intact
    expect(await store.getJson(baseKey)).toBeNull();
    for (let i = 0; i < (manifest?.parts ?? 0); i++) {
      expect(await store.getJson(`${baseKey}:part:${i}`)).toBeNull();
    }
    expect(await store.delByPrefix(`${baseKey}`)).toBe(0);
    expect(await store.getDocumentContent(sessId, keptDoc.id)).not.toBeNull();

    // Old cache key was deleted and the computed cache key changed
    expect(await store.getJson(cacheKeyBefore)).toBeNull();
    expect(await store.delByPrefix(`cache:${sessId}:`)).toBe(0);

    const sessionAfter = (await store.getSessionMeta(sessId))!;
    const cacheKeyAfter = await buildQueryCacheKey({
      sessionId: sessId,
      workspaceId: "default",
      docIds: [keptDoc.id],
      docHashes: [keptDoc.doc_hash],
      chunkVersionHash: String(sessionAfter.chunk_version),
      llm: "gemini-2.5-flash",
      promptVersion: PROMPT_VERSION,
      question: "What is in the kept note?"
    });
    expect(cacheKeyAfter).not.toBe(cacheKeyBefore);

    // Next query recomputes (cache miss) and writes under the new cache key
    const q3 = await postQuery(
      new Request("http://localhost:3000/api/query", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ q: "What is in the kept note?", workspace: "default" })
      })
    );
    expect(await q3.text()).toContain('"cache_hit":false');
    expect(llmCalls).toBe(2);
    expect(await store.getJson(cacheKeyAfter)).not.toBeNull();
  });
});
