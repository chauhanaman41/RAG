import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_WORKSPACE_CHARS, sanitizeErrorMessage, sha256Hex } from "@inkwell/core";
import { MemoryStateStore, ProviderRouter } from "@inkwell/providers";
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
    process.env.CRON_SECRET = "test-cron-secret-32chars-minimum";
    process.env.SESSION_SECRET = "test-session-secret-32chars-min";
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    globalThis.__inkwellRouter = new ProviderRouter({
      state: new MemoryStateStore()
    });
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
      text: "stale",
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
    process.env.UPSTASH_REDIS_REST_TOKEN = "gQAAAAAAfakeUpstashToken12345";
    process.env.GEMINI_API_KEY = "AQ.Ab8fakeGeminiKey12345";
    process.env.GROQ_API_KEY = "gsk_fakeGroqKey12345";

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
});
