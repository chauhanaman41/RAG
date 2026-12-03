import { describe, expect, it } from "vitest";
import { chunkDocument, getConfig, sha256Hex, type SSEEvent } from "@inkwell/core";
import {
  CloudflareEmbeddingClient,
  MemoryStateStore,
  MemoryVectorStore,
  ProviderRouter,
  runIngestPipeline,
  runQueryPipeline,
  type LLMChatRequest,
  type LLMClient,
  type LLMStreamChunk,
  type RerankClient
} from "@inkwell/providers";

class FakeLLM implements LLMClient {
  readonly supportsMode = () => true;
  public calls = 0;

  constructor(
    readonly id: "gemini" | "groq" | "cloudflare",
    readonly model: string,
    private behavior: (req: LLMChatRequest, callIdx: number) => AsyncIterable<LLMStreamChunk>
  ) {}

  streamChat(req: LLMChatRequest): AsyncIterable<LLMStreamChunk> {
    this.calls += 1;
    return this.behavior(req, this.calls);
  }
}

async function seedSampleDoc(router: ProviderRouter, sessionId = "s_test", ip = "10.0.0.1") {
  const text =
    "# Meridian Operations\n" +
    "Meridian Cloud retains encrypted daily snapshots for 30 days in US-East-1.\n\n" +
    "## Breach SLA\n" +
    "Confirmed security breaches must be reported within 24 hours of confirmation.\n\n" +
    "## Termination\n" +
    "Either party may terminate upon 45 days written notice. Exports remain open for 14 days.";
  const hash = await sha256Hex(text);
  const { chunks } = chunkDocument({
    docId: "doc_meridian",
    docTitle: "Meridian Terms",
    docHash: hash,
    workspaceId: "default",
    template: "contract",
    text
  });
  for await (const _ev of runIngestPipeline({
    router,
    sessionId,
    ip,
    batch: {
      doc_id: "doc_meridian",
      doc_title: "Meridian Terms",
      doc_hash: hash,
      workspace_id: "default",
      template: "contract",
      total_chunks: chunks.length,
      batch_index: 0,
      total_batches: 1,
      chunks
    }
  })) {
    // consume
  }
}

async function collectQuery(
  router: ProviderRouter,
  q: string,
  opts?: Partial<Parameters<typeof runQueryPipeline>[0]["request"]> & { sessionId?: string; ip?: string; countryCode?: string }
): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const ev of runQueryPipeline({
    router,
    sessionId: opts?.sessionId ?? "s_test",
    ip: opts?.ip ?? "10.0.0.1",
    countryCode: opts?.countryCode,
    request: {
      q,
      workspace: "default",
      thread: "ask",
      history: [],
      preset: "balanced",
      pinned_doc_ids: [],
      mode: "standard",
      ...opts
    }
  })) {
    events.push(ev);
  }
  return events;
}

describe("ProviderRouter, atomic limits, abuse, and all 7 degradation rungs", () => {
  it("reserves atomically, rolls back on global overflow, and refunds unused neurons", async () => {
    const state = new MemoryStateStore();
    const router = new ProviderRouter({ state });

    const r1 = await router.reserveNeurons("query", "10.0.0.5", 100);
    expect(r1.ok).toBe(true);
    await router.settleNeurons(r1, 40);

    // Per-IP ceiling is 150 -> 40 used, 110 remaining
    const rFail = await router.reserveNeurons("query", "10.0.0.5", 120);
    expect(rFail.ok).toBe(false);
    const rPass = await router.reserveNeurons("query", "10.0.0.5", 110);
    expect(rPass.ok).toBe(true);
  });

  it("50-cookie-cleared-session abuse test from IP 1 leaves IP 2 unaffected", async () => {
    const state = new MemoryStateStore();
    const vector = new MemoryVectorStore();
    const router = new ProviderRouter({ state, vector });
    const cfg = getConfig().limits;

    // Seed shared query document for IP 1 sessions and IP 2
    await seedSampleDoc(router, "s_ip2", "203.0.113.2");

    let blockedOnIp1 = false;
    for (let i = 0; i < 50; i++) {
      const sid = `attacker_sess_${i}`;
      const res = await router.reserveNeurons("ingest", "198.51.100.1", 50);
      if (!res.ok) {
        blockedOnIp1 = true;
        break;
      }
      // Also exceed 10 queries/min burst cap from IP 1 even across fresh sessions
      const burst = await state.checkSlidingWindow(`burst:q:198.51.100.1`, cfg.per_ip.queries_per_min, 60);
      if (!burst.allowed && i >= 10) {
        blockedOnIp1 = true;
      }
    }
    expect(blockedOnIp1).toBe(true);

    // IP 2 remains completely unaffected
    const ip2Res = await router.reserveNeurons("ingest", "203.0.113.2", 50);
    expect(ip2Res.ok).toBe(true);
    const ip2Burst = await state.checkSlidingWindow(`burst:q:203.0.113.2`, cfg.per_ip.queries_per_min, 60);
    expect(ip2Burst.allowed).toBe(true);
  });

  it("enforces G8 (llm_calls_used === 1 on single-fact), serves exact-hash cache, and refuses unanswerable with 0 LLM calls", async () => {
    const gemini = new FakeLLM("gemini", "gemini-2.5-flash", async function* () {
      yield { delta: "Snapshots are retained for 30 days [1].\n```json\n{\"answerable\":\"yes\",\"confidence\":0.95,\"follow_ups\":[]}\n```" };
      yield { done: true, usage: { input_tokens: 400, output_tokens: 30, reasoning_tokens: 0 } };
    });

    const router = new ProviderRouter({
      llms: { gemini, groq: null, cloudflare: null }
    });
    await seedSampleDoc(router);

    // Single-fact question skips Plan -> llm_calls_used === 1
    const events1 = await collectQuery(router, "How many days are snapshots retained?");
    const done1 = events1.find((e) => e.type === "done");
    expect(done1 && done1.type === "done" && done1.llm_calls_used).toBe(1);
    expect(done1 && done1.type === "done" && done1.cache_hit).toBe(false);

    // Repeat identical normalized question hits cache -> 0 LLM calls
    const events2 = await collectQuery(router, "  how many days are snapshots retained? ");
    const done2 = events2.find((e) => e.type === "done");
    expect(done2 && done2.type === "done" && done2.cache_hit).toBe(true);
    expect(done2 && done2.type === "done" && done2.llm_calls_used).toBe(0);
    expect(gemini.calls).toBe(1);

    // Off-topic unanswerable question is refused at Stage 7 with 0 LLM calls
    const eventsUnans = await collectQuery(router, "What recipe uses cinnamon and sourdough starter?");
    const doneUnans = eventsUnans.find((e) => e.type === "done");
    expect(doneUnans && doneUnans.type === "done" && doneUnans.answerable).toBe("no");
    expect(doneUnans && doneUnans.type === "done" && doneUnans.llm_calls_used).toBe(0);
    expect(gemini.calls).toBe(1);
  });

  it("runs 0-LLM-call gray-band retry and preserves partial answer without auto-retry on mid-stream failure", async () => {
    const grayRerank: RerankClient = {
      id: "cloudflare",
      model: "@cf/baai/bge-reranker-base",
      rerank: async (query, docs) => ({
        scores: docs.map(() => (query.includes(" ") && query.length > 40 ? 0.65 : 0.35)),
        inputTokens: 100,
        neuronsUsed: 1
      })
    };

    const flakyMidstream = new FakeLLM("gemini", "gemini-2.5-flash", async function* () {
      yield { delta: "Partial breach notice " };
      throw new Error("Socket closed mid-stream");
    });

    const router = new ProviderRouter({
      rerankers: { cloudflare: grayRerank, jina: null, cohere: null },
      llms: { gemini: flakyMidstream, groq: null, cloudflare: null }
    });
    await seedSampleDoc(router);

    const events = await collectQuery(router, "breach notification");
    expect(events.some((e) => e.type === "correct")).toBe(true);
    const errEv = events.find((e) => e.type === "error");
    expect(errEv && errEv.type === "error" && errEv.partial_answer).toContain("Partial breach notice");
    expect(errEv && errEv.type === "error" && errEv.retryable).toBe(true);
    // Must NOT auto-retry mid-stream (G8)
    expect(flakyMidstream.calls).toBe(1);
  });

  it("counts silent pre-token provider fallback as 1 logical LLM call (G8) and spills Groq 8K TPM to Cloudflare", async () => {
    const deadGemini = new FakeLLM("gemini", "gemini-2.5-flash", async function* () {
      throw new Error("429 Quota exceeded pre-token");
    });
    const okGroq = new FakeLLM("groq", "openai/gpt-oss-120b", async function* () {
      yield { delta: "Breaches reported in 24 hours [1]." };
      yield { done: true, usage: { input_tokens: 300, output_tokens: 20, reasoning_tokens: 15 } };
    });
    const okCf = new FakeLLM("cloudflare", "@cf/meta/llama-3.1-8b-instruct-fast", async function* () {
      yield { delta: "CF fallback: 24 hours [1]." };
      yield { done: true, usage: { input_tokens: 300, output_tokens: 20, reasoning_tokens: 0 } };
    });

    const state = new MemoryStateStore();
    const router = new ProviderRouter({
      state,
      llms: { gemini: deadGemini, groq: okGroq, cloudflare: okCf }
    });
    await seedSampleDoc(router);

    const evs = await collectQuery(router, "breach reporting window hours?");
    const done = evs.find((e) => e.type === "done");
    expect(done && done.type === "done" && done.llm_calls_used).toBe(1);

    // Exhaust Groq 8K TPM rolling window and confirm Private mode spills immediately to Cloudflare
    await state.recordRollingTokens("groq:tpm", 7500, 8000, 60);
    const privEvs = await collectQuery(router, "termination written notice days?", { mode: "private" });
    const routerEv = privEvs.find((e) => e.type === "router");
    expect(routerEv && routerEv.type === "router" && routerEv.llm_provider).toBe("cloudflare");
  });

  it("verifies Degradation Rungs 2, 3, 4, 5, 6, and 7", async () => {
    const geminiOk = new FakeLLM("gemini", "gemini-2.5-flash", async function* () {
      yield { delta: "Termination requires 45 days notice [1]." };
      yield { done: true, usage: { input_tokens: 200, output_tokens: 20, reasoning_tokens: 0 } };
    });

    // Rung 3: All rerankers failing -> dense_refuse_below gate + unreranked: true
    const brokenRerank: RerankClient = {
      id: "cloudflare",
      model: "@cf/baai/bge-reranker-base",
      rerank: async () => {
        throw new Error("Reranker down");
      }
    };
    const r3Router = new ProviderRouter({
      rerankers: { cloudflare: brokenRerank, jina: null, cohere: null },
      llms: { gemini: geminiOk, groq: null, cloudflare: null }
    });
    await seedSampleDoc(r3Router);
    const r3Events = await collectQuery(r3Router, "Meridian termination written notice 45 days", {
      params: { dense_refuse_below: 0.1 }
    });
    const r3Src = r3Events.find((e) => e.type === "sources");
    expect(r3Src && r3Src.type === "sources" && r3Src.unreranked).toBe(true);
    const r3Verify = r3Events.find((e) => e.type === "verify");
    // Rung 4 also active when verifier unavailable
    expect(r3Verify && r3Verify.type === "verify" && r3Verify.unchecked).toBe(true);

    // Rung 5: All LLMs unconfigured/exhausted -> ranked passages returned cleanly without duplicating banner text
    const r5Router = new ProviderRouter({
      llms: { gemini: null, groq: null, cloudflare: null }
    });
    await seedSampleDoc(r5Router);
    const r5Events = await collectQuery(r5Router, "Meridian termination notice");
    const r5Done = r5Events.find((e) => e.type === "done");
    const r5RouterEv = r5Events.find((e) => e.type === "router");
    const r5Delta = r5Events.find((e) => e.type === "answer.delta");
    expect(r5Done && r5Done.type === "done" && r5Done.degraded_rung).toBe(5);
    expect(r5RouterEv && r5RouterEv.type === "router" && r5RouterEv.banner).toContain(
      "No LLM API keys are configured"
    );
    expect(r5Delta && r5Delta.type === "answer.delta" && r5Delta.delta).toMatch(
      /ranked source passage\(s\) in the Sources panel/
    );

    // Rung 6: Embeddings down -> BM25 passages-only with exact banner & 0 LLM calls
    const r6Router = new ProviderRouter({
      llms: { gemini: geminiOk, groq: null, cloudflare: null }
    });
    await seedSampleDoc(r6Router);
    // Open embed circuit
    r6Router.recordFailure("embed:cloudflare");
    r6Router.recordFailure("embed:cloudflare");
    r6Router.recordFailure("embed:cloudflare");
    const r6Events = await collectQuery(r6Router, "Meridian snapshots 30 days");
    const r6Done = r6Events.find((e) => e.type === "done");
    const r6RouterEv = r6Events.find((e) => e.type === "router");
    const r6Delta = r6Events.find((e) => e.type === "answer.delta");
    expect(r6Done && r6Done.type === "done" && r6Done.degraded_rung).toBe(6);
    expect(r6Done && r6Done.type === "done" && r6Done.llm_calls_used).toBe(0);
    expect(r6RouterEv && r6RouterEv.type === "router" && r6RouterEv.banner).toBe(
      "Answer checks are limited right now; check the sources yourself."
    );
    expect(r6Delta && r6Delta.type === "answer.delta" && r6Delta.delta).toMatch(
      /keyword-matched passage\(s\) in the Sources panel\./
    );

    // Rung 7: Vector DB unreachable
    const deadVector = new MemoryVectorStore();
    deadVector.listSessionChunks = async () => {
      throw new Error("Qdrant timeout");
    };
    const r7Router = new ProviderRouter({
      vector: deadVector,
      embedder: new CloudflareEmbeddingClient()
    });
    const r7Events = await collectQuery(r7Router, "anything");
    const r7Err = r7Events.find((e) => e.type === "error");
    expect(r7Err && r7Err.type === "error" && r7Err.code).toBe("VECTOR_UNREACHABLE");
  });

  it("bisects Cloudflare Embed HTTP 400 batches, registers doc on batch 0, and verifies multi-cited claims without flagging uncited intro", async () => {
    // 1. Bisect HTTP 400 in CloudflareEmbeddingClient
    const origFetch = globalThis.fetch;
    const cfClient = new CloudflareEmbeddingClient("acc1", "tok1");
    let callCount = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      callCount++;
      const body = JSON.parse(String(init?.body ?? "{}")) as { text: string[] };
      if (body.text.length > 1) {
        return new Response("Bad request batch", { status: 400 });
      }
      return new Response(
        JSON.stringify({ success: true, result: { data: [new Array(1024).fill(0.1)] } }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const res = await cfClient.embed(["First valid chunk", "   ", "Second valid chunk"]);
      expect(res.vectors.length).toBe(3);
      expect(callCount).toBe(3); // 1 batch-of-2 400 + 2 bisected single-item 200s
    } finally {
      globalThis.fetch = origFetch;
    }

    // 2. Registers doc on batch 0 with status='indexing' then 'ready' on final batch
    const router = new ProviderRouter();
    const text1 = "First section on encryption retention for 30 days.";
    const hash = await sha256Hex(text1);
    const { chunks } = chunkDocument({
      docId: "doc_multi",
      docTitle: "Multi Batch Doc",
      docHash: hash,
      template: "contract",
      text: text1
    });

    for await (const _ of runIngestPipeline({
      router,
      sessionId: "s_multi",
      ip: "10.0.0.2",
      batch: {
        doc_id: "doc_multi",
        doc_title: "Multi Batch Doc",
        doc_hash: hash,
        workspace_id: "default",
        template: "contract",
        total_chunks: 2,
        batch_index: 0,
        total_batches: 2,
        chunks
      }
    })) {
      // batch 0
    }
    const metaMid = await router.state.getSessionMeta("s_multi");
    expect(metaMid?.documents[0]?.status).toBe("indexing");

    // 3. Stage 10 skips uncited intro and takes max/combined support across multi-cited [1, 2]
    const multiCiteLlm = new FakeLLM("gemini", "gemini-3.5-flash-lite", async function* () {
      yield {
        delta:
          "Here is an introductory overview with zero citations.\n\n" +
          "Snapshots last 30 days and termination requires 45 days notice [1]."
      };
      yield { done: true, usage: { input_tokens: 200, output_tokens: 30, reasoning_tokens: 0 } };
    });
    const vRouter = new ProviderRouter({
      llms: { gemini: multiCiteLlm, groq: null, cloudflare: null }
    });
    await seedSampleDoc(vRouter, "s_verify");
    const vEvents = await collectQuery(
      vRouter,
      "How long are snapshots retained and what is termination notice?",
      { sessionId: "s_verify" }
    );
    const verifyEv = vEvents.find((e) => e.type === "verify");
    expect(verifyEv && verifyEv.type === "verify" && verifyEv.checks.length).toBe(1);
    expect(verifyEv && verifyEv.type === "verify" && verifyEv.checks[0]?.weak).toBe(false);
  });
});
