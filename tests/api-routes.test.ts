import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { chunkDocument, sanitizeErrorMessage, sha256Hex } from "@inkwell/core";
import { MemoryStateStore, MemoryVectorStore, ProviderRouter } from "@inkwell/providers";
import { GET as getNotebook, DELETE as deleteNotebook } from "../apps/web/src/app/api/notebook/route";
import { POST as postIngest } from "../apps/web/src/app/api/ingest/route";
import { GET as getProviders } from "../apps/web/src/app/api/providers/route";
import { GET as runCronPurge } from "../apps/web/src/app/api/cron/purge/route";
import {
  GET as getWorkspaces,
  POST as createWorkspace,
  PATCH as patchWorkspace,
  DELETE as deleteWorkspace
} from "../apps/web/src/app/api/workspaces/route";
import {
  GET as getChunks,
  PATCH as patchChunks,
  DELETE as deleteChunk
} from "../apps/web/src/app/api/chunks/route";

function cookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0]! : "";
}

describe("Next.js API contract, workspaces, chunk inspector, and 2-day cron outage test", () => {
  beforeEach(() => {
    process.env.CRON_SECRET = "test-cron-secret-32chars-minimum";
    process.env.SESSION_SECRET = "test-session-secret-32chars-min";
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    globalThis.__inkwellRouter = new ProviderRouter({
      state: new MemoryStateStore(),
      vector: new MemoryVectorStore()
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

  it("handles ingest, SHA-256 attach, detach vs delete, chunk edit/test retrieval, and Delete my data", async () => {
    const nbRes = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    expect(nbRes.status).toBe(200);
    const cookie = cookieFrom(nbRes);
    expect(cookie).toContain("inkwell_sid=");

    const text = "Section 1\nSolar microgrids achieved 99.4% uptime.\n\nSection 2\nBattery efficiency reached 91.5%.";
    const docHash = await sha256Hex(text);
    const { chunks } = chunkDocument({
      docId: "doc_solar",
      docTitle: "Solar Study",
      docHash,
      workspaceId: "default",
      template: "paper",
      text
    });

    const ingestRes = await postIngest(
      new Request("http://localhost:3000/api/ingest", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          doc_id: "doc_solar",
          doc_title: "Solar Study",
          doc_hash: docHash,
          workspace_id: "default",
          template: "paper",
          total_chunks: chunks.length,
          batch_index: 0,
          total_batches: 1,
          chunks
        })
      })
    );
    expect(ingestRes.status).toBe(200);
    const ingestNdjson = await ingestRes.text();
    expect(ingestNdjson).toContain('"type":"done"');

    // Create second workspace & attach via SHA-256 without re-embedding
    const wsRes = await createWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "Lab Review", mode: "chat" })
      })
    );
    expect(wsRes.status).toBe(201);
    const { workspace: ws2 } = (await wsRes.json()) as { workspace: { id: string } };

    const attachRes = await patchWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ action: "attach", workspace_id: ws2.id, doc_hash: docHash })
      })
    );
    expect(attachRes.status).toBe(200);

    // Detach from default workspace: points must stay because ws2 still holds doc_solar
    const detachDefault = await patchWorkspace(
      new Request("http://localhost:3000/api/workspaces", {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ action: "detach", workspace_id: "default", doc_id: "doc_solar" })
      })
    );
    const detachJson = (await detachDefault.json()) as { deleted: number };
    expect(detachJson.deleted).toBe(0);

    // Chunk Inspector edit + test retrieval
    const listRes = await getChunks(
      new Request(`http://localhost:3000/api/chunks?workspace=${ws2.id}`, { headers: { cookie } })
    );
    const { chunks: ws2Chunks } = (await listRes.json()) as { chunks: Array<{ chunk_id: string }> };
    expect(ws2Chunks.length).toBeGreaterThan(0);

    const editRes = await patchChunks(
      new Request("http://localhost:3000/api/chunks", {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          action: "edit",
          chunk_id: ws2Chunks[0]!.chunk_id,
          text: "Solar microgrids achieved 99.8% uptime after inverter calibration."
        })
      })
    );
    expect(editRes.status).toBe(200);

    const testRetRes = await getChunks(
      new Request(`http://localhost:3000/api/chunks?workspace=${ws2.id}&test_q=inverter%20calibration`, {
        headers: { cookie }
      })
    );
    const testRetJson = (await testRetRes.json()) as { results: Array<{ text: string }> };
    expect(testRetJson.results[0]!.text).toContain("99.8%");

    // Delete chunk/workspace/notebook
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

  it("hides pools from public /api/providers and passes 2-day cron-outage + 7-day purge test", async () => {
    // Public providers check omits pools
    const pubRes = await getProviders(new Request("http://localhost:3000/api/providers"));
    const pubJson = (await pubRes.json()) as Record<string, unknown>;
    expect(pubJson.pools).toBeUndefined();

    const router = globalThis.__inkwellRouter!;
    // Simulate 2-day (48h) cron outage
    const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    await router.state.setJson("cron:last_heartbeat_at", twoDaysAgo, 86400 * 30);

    // Create an expired 8-day-old session and an active 1-day-old session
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
    await router.state.saveSessionMeta({
      session_id: "active_sess",
      created_at: oneDayAgo,
      last_active_at: oneDayAgo,
      workspaces: [],
      documents: [],
      chunk_version: 1
    });

    // Owner status flags cron_stale === true during outage
    const ownerBefore = await getProviders(
      new Request("http://localhost:3000/api/providers", {
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }
      })
    );
    const ownerBeforeJson = (await ownerBefore.json()) as { cron_stale: boolean; pools: unknown };
    expect(ownerBeforeJson.pools).toBeDefined();
    expect(ownerBeforeJson.cron_stale).toBe(true);

    // Unauthorized cron call rejected
    const unauthCron = await runCronPurge(new Request("http://localhost:3000/api/cron/purge"));
    expect(unauthCron.status).toBe(401);

    // Authorized cron catch-up purge clears stale_sess, preserves active_sess, and updates heartbeat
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
    expect(await router.state.getSessionMeta("active_sess")).not.toBeNull();

    // Owner status now clears cron_stale flag
    const ownerAfter = await getProviders(
      new Request("http://localhost:3000/api/providers", {
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }
      })
    );
    const ownerAfterJson = (await ownerAfter.json()) as { cron_stale: boolean };
    expect(ownerAfterJson.cron_stale).toBe(false);
  });

  it("handles chunk delete endpoint", async () => {
    const nb = await getNotebook(new Request("http://localhost:3000/api/notebook"));
    const cookie = cookieFrom(nb);
    const res = await deleteChunk(
      new Request("http://localhost:3000/api/chunks?chunk_id=missing", {
        method: "DELETE",
        headers: { cookie }
      })
    );
    expect(res.status).toBe(200);
  });

  it("never leaks secrets in /api/providers, error sanitizers, or .env.example", async () => {
    process.env.QDRANT_API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fake.payload";
    process.env.CF_AI_TOKEN = "cfut_fakeTokenValue12345";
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
      process.env.QDRANT_API_KEY,
      process.env.CF_AI_TOKEN,
      process.env.UPSTASH_REDIS_REST_TOKEN,
      process.env.GEMINI_API_KEY,
      process.env.GROQ_API_KEY,
      process.env.CRON_SECRET!
    ]) {
      expect(pubText).not.toContain(secret);
      expect(ownerText).not.toContain(secret);
    }

    const scrubbed = sanitizeErrorMessage(
      new Error("Fetch failed at https://secret.upstash.io with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def and cfut_123456")
    );
    expect(scrubbed).not.toContain("https://secret.upstash.io");
    expect(scrubbed).not.toContain("eyJhbGci");
    expect(scrubbed).not.toContain("cfut_");

    const envExample = fs.readFileSync(path.resolve(process.cwd(), ".env.example"), "utf8");
    expect(envExample).not.toMatch(/cfut_|gsk_|AQ\.|gQAAA|eyJhbGci/);
  });
});
