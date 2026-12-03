import { describe, expect, it } from "vitest";
import type { SSEEvent } from "@inkwell/core";
import {
  ProviderRouter,
  runQueryPipeline,
  runUnifiedIngest,
  UpstashStateStore,
  type LLMClient
} from "@inkwell/providers";

async function collectQuery(
  router: ProviderRouter,
  q: string,
  sessionId = "sess_test"
): Promise<SSEEvent[]> {
  const out: SSEEvent[] = [];
  for await (const ev of runQueryPipeline({
    router,
    sessionId,
    ip: "127.0.0.1",
    countryCode: "US",
    request: {
      q,
      workspace: "default",
      thread: "ask",
      history: [],
      preset: "balanced",
      pinned_doc_ids: [],
      mode: "standard"
    }
  })) {
    out.push(ev);
  }
  return out;
}

describe("Unified ingest, Redis persistence, per-browser workspace isolation, and LLM fallback", () => {
  it("persists session metadata and per-page documents into Redis with 7-day TTL and refreshes TTL on touch", async () => {
    const kv = new Map<string, string>();
    const cmds: Array<Array<string | number>> = [];
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const cmd = JSON.parse(String(init?.body ?? "[]")) as Array<string | number>;
      cmds.push(cmd);
      const op = String(cmd[0]).toUpperCase();
      if (op === "GET") {
        return new Response(JSON.stringify({ result: kv.get(String(cmd[1])) ?? null }), { status: 200 });
      }
      if (op === "SET") {
        const key = String(cmd[1]);
        const val = String(cmd[2]);
        const isNx = cmd.includes("NX");
        if (isNx && kv.has(key)) return new Response(JSON.stringify({ result: null }), { status: 200 });
        kv.set(key, val);
        return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
      }
      if (op === "EXPIRE") {
        return new Response(JSON.stringify({ result: kv.has(String(cmd[1])) ? 1 : 0 }), { status: 200 });
      }
      if (op === "DEL") {
        let deleted = 0;
        for (const k of cmd.slice(1)) {
          if (kv.delete(String(k))) deleted++;
        }
        return new Response(JSON.stringify({ result: deleted }), { status: 200 });
      }
      if (op === "SADD" || op === "SREM") {
        return new Response(JSON.stringify({ result: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: ["0", []] }), { status: 200 });
    }) as typeof fetch;

    try {
      const redis = new UpstashStateStore("https://mock.upstash.io", "tok");
      const router = new ProviderRouter({ state: redis });
      const ing = await runUnifiedIngest({
        router,
        sessionId: "sess_redis",
        ip: "127.0.0.1",
        input: {
          title: "Syllabus Notes.pdf",
          workspace_id: "default",
          text: "Watermarks handle late data in Spark Streaming.",
          page_count: 3,
          pages: { "1": "Intro", "2": "Watermarks handle late data in Spark Streaming." },
          source_type: "pdf"
        }
      });

      expect(ing.ok).toBe(true);
      const docKey = `doc:sess_redis:${ing.document!.id}`;
      expect(kv.has("session:sess_redis")).toBe(true);
      expect(kv.has(docKey)).toBe(true);
      expect(cmds.some((c) => c[0] === "SET" && c[1] === docKey && c.includes(604800))).toBe(true);

      // Simulate returning a day later after hourly debounce cleared
      kv.delete("touch:sess_redis");
      await redis.touchSession("sess_redis", 7, 3600);
      expect(cmds.some((c) => c[0] === "EXPIRE" && c[1] === docKey && c[2] === 604800)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("isolates per-browser sessions, enforces 300k workspace char cap, and flags duplicate uploads", async () => {
    const router = new ProviderRouter();
    const resA = await runUnifiedIngest({
      router,
      sessionId: "browser_a",
      ip: "10.0.0.1",
      input: {
        title: "Browser A Doc.txt",
        workspace_id: "default",
        text: "Browser A confidential note.",
        source_type: "txt"
      }
    });
    expect(resA.ok).toBe(true);

    // Same text in Browser B creates its own document without seeing Browser A
    const resB = await runUnifiedIngest({
      router,
      sessionId: "browser_b",
      ip: "10.0.0.2",
      input: {
        title: "Browser B Doc.txt",
        workspace_id: "default",
        text: "Browser A confidential note.",
        source_type: "txt"
      }
    });
    expect(resB.ok).toBe(true);
    expect(resB.deduplicated).toBe(false);

    // Re-uploading exact content in Browser A flags deduplicated: true
    const dupA = await runUnifiedIngest({
      router,
      sessionId: "browser_a",
      ip: "10.0.0.1",
      input: {
        title: "Duplicate.txt",
        workspace_id: "default",
        text: "Browser A confidential note.",
        source_type: "txt"
      }
    });
    expect(dupA.ok).toBe(true);
    expect(dupA.deduplicated).toBe(true);
    expect(dupA.message).toContain("Already uploaded");

    // Adding a second doc pushing total past 300,000 chars is rejected cleanly with 413
    const big = await runUnifiedIngest({
      router,
      sessionId: "browser_a",
      ip: "10.0.0.1",
      input: {
        title: "Huge.txt",
        workspace_id: "default",
        text: "y".repeat(300_000),
        source_type: "txt"
      }
    });
    expect(big.ok).toBe(false);
    expect(big.status).toBe(413);
    expect(big.message).toContain("300,000");
  });

  it("answers directly from stored Redis pages, falls back Gemini -> Groq, and caches repeated queries", async () => {
    const failingGemini: LLMClient = {
      id: "gemini",
      model: "gemini-2.5-flash",
      supportsMode: () => true,
      async *streamChat() {
        throw new Error("Gemini HTTP 429: quota exhausted");
      }
    };
    const groqOk: LLMClient = {
      id: "groq",
      model: "openai/gpt-oss-120b",
      supportsMode: () => true,
      async *streamChat() {
        yield { delta: "Watermarks bound late events [1]." };
        yield {
          done: true,
          usage: { input_tokens: 100, output_tokens: 12, reasoning_tokens: 0 }
        };
      }
    };

    const router = new ProviderRouter({ llms: { gemini: failingGemini, groq: groqOk } });
    await runUnifiedIngest({
      router,
      sessionId: "sess_q",
      ip: "127.0.0.1",
      input: {
        title: "Streaming Guide.pdf",
        workspace_id: "default",
        text: "Watermarks bound event-time lateness.",
        page_count: 1,
        pages: { "1": "Watermarks bound event-time lateness." },
        source_type: "pdf"
      }
    });

    const evs1 = await collectQuery(router, "How do watermarks work?", "sess_q");
    const done1 = evs1.find((e) => e.type === "done");
    const routerEv = evs1.find((e) => e.type === "router");
    expect(routerEv && routerEv.type === "router" && routerEv.llm_provider).toBe("groq");
    expect(done1 && done1.type === "done" && done1.cache_hit).toBe(false);

    const evs2 = await collectQuery(router, "How do watermarks work?", "sess_q");
    const done2 = evs2.find((e) => e.type === "done");
    expect(done2 && done2.type === "done" && done2.cache_hit).toBe(true);
  });
});
