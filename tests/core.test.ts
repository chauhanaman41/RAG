import { describe, expect, it } from "vitest";
import {
  auditPrivacyNotices,
  buildPrivacyNotices,
  buildQueryCacheKey,
  calculateShadowCostUsd,
  cleanExtractedText,
  computeCapacityStats,
  createSignedSessionToken,
  extractCitedSentences,
  findBestSpan,
  getConfig,
  getModelMaxTokens,
  isBlockedCountry,
  isValidCsrfOrigin,
  MAX_WORKSPACE_CHARS,
  parseAnswerOutput,
  parseStructuredAnswerJson,
  QueryRequestSchema,
  sanitizeErrorMessage,
  stripControlChars,
  stripFileExtension,
  stripStreamingFences,
  UnifiedIngestSchema,
  validateProviderRegister,
  validateVizGrounding,
  verifySignedSessionToken,
  VizSpecSchema
} from "@inkwell/core";

describe("@inkwell/core", () => {
  it("strips control chars and enforces bounds in UnifiedIngestSchema and QueryRequestSchema", () => {
    const parsedIng = UnifiedIngestSchema.parse({
      title: "Bad\u0000Title.pdf",
      workspace_id: "default",
      text: "Clean\u0001 text here",
      page_count: 1,
      pages: { "1": "Clean\u0002 page" },
      source_type: "pdf"
    });
    expect(parsedIng.title).toBe("BadTitle.pdf");
    expect(parsedIng.text).toBe("Clean text here");
    expect(parsedIng.pages?.["1"]).toBe("Clean page");
    expect(MAX_WORKSPACE_CHARS).toBe(300_000);

    const parsedQ = QueryRequestSchema.parse({
      q: "What is\u0007 the limit?",
      workspace: "default"
    });
    expect(parsedQ.q).toBe("What is the limit?");
    expect(parsedQ.pinned_doc_ids).toEqual([]);
  });

  it("parses structured JSON answers (direct and fenced) and rejects malformed payloads", () => {
    const direct = parseStructuredAnswerJson(
      JSON.stringify({
        found: true,
        answer: "Spark uses watermarks [1].",
        citations: [{ doc: "Guide.pdf", page: 2 }],
        visual: null
      })
    );
    expect(direct?.found).toBe(true);
    expect(direct?.citations).toEqual([{ doc: "Guide.pdf", page: 2 }]);

    const fenced = parseStructuredAnswerJson(
      '```json\n{"found": false, "answer": "This isn\'t covered in your uploaded documents.", "citations": [], "visual": null}\n```'
    );
    expect(fenced?.found).toBe(false);

    expect(parseStructuredAnswerJson("not json at all")).toBeNull();
  });

  it("validates grounded numeric visuals and rejects ungrounded numbers", () => {
    const raw = [
      "Revenue grew to $450k in Q2 [1]. Cost stayed flat [2].",
      "```viz",
      JSON.stringify({
        type: "bar",
        title: "Q2 Metrics",
        items: [
          { label: "Revenue", value: 450000 },
          { label: "Fabricated", value: 9999 }
        ]
      }),
      "```",
      "```json",
      JSON.stringify({ answerable: "yes", confidence: 0.92, follow_ups: [] }),
      "```"
    ].join("\n");

    const parsed = parseAnswerOutput(raw);
    expect(parsed.citedIndices).toEqual([1, 2]);
    expect(parsed.meta.answerable).toBe("yes");
    expect(parsed.viz?.type).toBe("bar");

    const sources = [
      {
        index: 1,
        chunk_id: "c1",
        doc_id: "d1",
        doc_title: "Q2 Report",
        text: "Q2 revenue reached $450k total.",
        heading_path: [],
        highlight_start: 0,
        highlight_end: 20
      }
    ];

    const checkBad = validateVizGrounding(parsed.viz!, sources);
    expect(checkBad.grounded).toBe(false);
    expect(checkBad.ungroundedNumbers).toContain(9999);

    const groundedRes = validateVizGrounding(
      { type: "bar", title: "Q2 Revenue", items: [{ label: "Q2", value: 450000 }, { label: "Target", value: 450 }] },
      sources
    );
    expect(groundedRes.grounded).toBe(true);
    expect(extractCitedSentences(parsed.markdown).length).toBe(2);
  });

  it("isolates exact-hash cache keys across session, workspace, sorted doc hashes, llm, promptVersion, and question", async () => {
    const base = {
      sessionId: "s1",
      workspaceId: "default",
      docIds: ["d1"],
      docHashes: ["hash_b", "hash_a"],
      chunkVersionHash: "1",
      llm: "gemini-2.5-flash",
      promptVersion: "v1",
      question: "What is the SLA?"
    };
    const k1 = await buildQueryCacheKey(base);
    const kSorted = await buildQueryCacheKey({ ...base, docHashes: ["hash_a", "hash_b"] });
    const kNorm = await buildQueryCacheKey({ ...base, question: "  what  is the  SLA? " });
    const kLlm = await buildQueryCacheKey({ ...base, llm: "openai/gpt-oss-120b" });
    const kWs = await buildQueryCacheKey({ ...base, workspaceId: "ws2" });
    const kPrompt = await buildQueryCacheKey({ ...base, promptVersion: "v2" });
    const kDocs = await buildQueryCacheKey({ ...base, docHashes: ["hash_a", "hash_c"] });

    expect(k1).toBe(kSorted);
    expect(k1).toBe(kNorm);
    expect(k1).not.toBe(kLlm);
    expect(k1).not.toBe(kWs);
    expect(k1).not.toBe(kPrompt);
    expect(k1).not.toBe(kDocs);
  });

  it("enforces EEA/UK/CH geo-block, CSRF origin checks, and HMAC cookies", async () => {
    expect(isBlockedCountry("DE")).toBe(true);
    expect(isBlockedCountry("GB")).toBe(true);
    expect(isBlockedCountry("CH")).toBe(true);
    expect(isBlockedCountry("US")).toBe(false);
    expect(isBlockedCountry("IN")).toBe(false);

    const hGood = new Headers({ origin: "https://inkwell.vercel.app" });
    const hEvil = new Headers({ origin: "https://evil.example" });
    expect(isValidCsrfOrigin("POST", hGood, "https://inkwell.vercel.app")).toBe(true);
    expect(isValidCsrfOrigin("POST", hEvil, "https://inkwell.vercel.app")).toBe(false);

    const token = await createSignedSessionToken("sess_12345678", "my-secret-key-32chars");
    expect(await verifySignedSessionToken(token, "my-secret-key-32chars")).toBe("sess_12345678");
    expect(await verifySignedSessionToken(`${token}x`, "my-secret-key-32chars")).toBeNull();
  });

  it("gates privacy notices to Gemini, Groq, Upstash, and Vercel and audits 90-day freshness", () => {
    const cfg = getConfig().providers;
    expect(cfg.providers.map((p) => p.id).sort()).toEqual(["gemini", "groq", "upstash", "vercel"]);
    expect(validateProviderRegister(cfg).valid).toBe(true);

    const notices = buildPrivacyNotices(cfg);
    expect(auditPrivacyNotices(notices, cfg).valid).toBe(true);
    expect(notices.all_modes).not.toMatch(/qdrant|cloudflare|jina|cohere/i);
    expect(notices.inference).not.toMatch(/qdrant|cloudflare|jina|cohere/i);
    expect(notices.all_modes).not.toContain("no-training");

    const poisoned = { ...notices, inference: "Primary grounded inference uses Google Gemini (no-training guaranteed)." };
    expect(auditPrivacyNotices(poisoned, cfg).valid).toBe(false);

    const staleCfg = structuredClone(cfg);
    staleCfg.providers[0]!.training_policy = "no-training";
    staleCfg.providers[0]!.checked_on = "2020-01-01";
    expect(validateProviderRegister(staleCfg).valid).toBe(false);
  });

  it("computes free-tier capacity stats and keeps actual cost at $0.00", () => {
    const stats = computeCapacityStats(getConfig());
    expect(stats.maxWorkspaceChars).toBe(300_000);
    expect(stats.geminiContextChars).toBe(300_000);
    expect(stats.groqContextChars).toBe(18_000);
    expect(stats.groqTpm).toBe(8000);
    expect(stats.groqTpd).toBe(200_000);

    const usd = calculateShadowCostUsd([
      { model: "gemini-2.5-flash", input_tokens: 10000, output_tokens: 1000 }
    ]);
    expect(usd).toBeGreaterThan(0);
    expect(getConfig().pricing.actual_cost_usd).toBe(0);
  });

  it("cleans PDF soft-hyphens, preserves code blocks/tables, and strips only file extension for titles", () => {
    const dirty = [
      "The pho- tograph was col- lected from a lan- guage corpus.\u0000",
      "SELECT COUNT(*) FROM events -- SQL comment",
      "~~~|||;;;^^^!!!@@@###$$$%%%&&&***~~~|||",
      "| Line | On-Time % |",
      "| --- | --- |",
      "| Valley Shuttle | 96.5 |"
    ].join("\n");

    const cleaned = cleanExtractedText(dirty);
    expect(cleaned).toContain("photograph");
    expect(cleaned).toContain("collected");
    expect(cleaned).toContain("language");
    expect(cleaned).toContain("SELECT COUNT(*) FROM events -- SQL comment");
    expect(cleaned).toContain("~~~|||");
    expect(cleaned).toContain("| Valley Shuttle | 96.5 |");

    expect(stripFileExtension("Unit 6 and 7.v2.pdf")).toBe("Unit 6 and 7.v2");
  });

  it("suppresses streaming viz/json fences cleanly", () => {
    const streaming = "Here is a summary intro.\n\nRevenue grew to $450k [1].\n```viz\n{\"type\":\"bar\"";
    const s = stripStreamingFences(streaming);
    expect(s.sketchingViz).toBe(true);
    expect(s.prose).not.toContain("```viz");
    expect(s.prose).not.toContain("\"type\"");

    const parsed = parseAnswerOutput(`${streaming},"title":"Rev","items":[{"label":"A","value":1},{"label":"B","value":2}]}\n\`\`\`\n\`\`\``);
    expect(parsed.markdown).not.toContain("```");
    expect(parsed.viz?.type).toBe("bar");
  });

  it("supports only table, bar, line, and flow schemas and rejects removed visual types", () => {
    expect(
      VizSpecSchema.safeParse({
        type: "line",
        title: "Latency Trend",
        unit: "ms",
        items: [{ label: "T1", value: 12 }, { label: "T2", value: 18 }]
      }).success
    ).toBe(true);

    expect(
      VizSpecSchema.safeParse({
        type: "flow",
        title: "Pipeline",
        nodes: [{ id: "a", label: "Ingest" }, { id: "b", label: "Process" }],
        edges: [{ from: "a", to: "b" }]
      }).success
    ).toBe(true);

    for (const removedType of ["timeline", "comparison", "metric_cards"]) {
      expect(VizSpecSchema.safeParse({ type: removedType, title: "Old" }).success).toBe(false);
    }

    expect(
      validateVizGrounding(
        {
          type: "flow",
          title: "Bad Edge",
          nodes: [{ id: "a", label: "Step A" }, { id: "b", label: "Step B" }],
          edges: [{ from: "a", to: "missing" }]
        },
        []
      ).grounded
    ).toBe(false);
  });

  it("locates best highlight spans in source pages for query terms", () => {
    const page = "Introductory paragraph about storage engines. Hive VARCHAR holds up to 65355 bytes here.";
    const hit = findBestSpan(page, "VARCHAR limit in Hive");
    expect(page.slice(hit.start, hit.end)).toContain("Hive");

    const miss = findBestSpan(page, "unrelated zebra");
    expect(miss.start).toBe(0);
    expect(miss.end).toBeGreaterThan(0);
  });

  it("validates table numeric cells and 0.5% tolerance in validateVizGrounding", () => {
    const sources = [
      {
        index: 1,
        chunk_id: "c1",
        doc_id: "d1",
        doc_title: "Benchmarks",
        text: "Throughput reached 200 MB/s and p99 latency dropped to 12.5 ms.",
        heading_path: [],
        highlight_start: 0,
        highlight_end: 20
      }
    ];

    const okTable = validateVizGrounding(
      {
        type: "table",
        title: "Benchmarks",
        headers: ["Metric", "Value"],
        rows: [["Throughput", 200], ["p99 latency", "12.5 ms"]]
      },
      sources
    );
    expect(okTable.grounded).toBe(true);

    const badTable = validateVizGrounding(
      {
        type: "table",
        title: "Benchmarks",
        headers: ["Metric", "Value"],
        rows: [["Invented", 888]]
      },
      sources
    );
    expect(badTable.grounded).toBe(false);
    expect(badTable.ungroundedNumbers).toContain(888);
  });

  it("strips dangerous control characters while preserving tabs and newlines", () => {
    expect(stripControlChars("Line1\n\tLine2\u0000\u0007")).toBe("Line1\n\tLine2");
  });

  it("returns configured model max tokens and scrubs URLs and tokens from errors", () => {
    expect(getModelMaxTokens("gemini-3.5-flash-lite")).toBe(8192);
    expect(getModelMaxTokens("gemini-2.5-flash")).toBe(8192);
    expect(getModelMaxTokens("unknown-model", 1024)).toBe(1024);

    const safe = sanitizeErrorMessage(new Error("Request to https://example.com/secret?k=1 failed"));
    expect(safe).not.toContain("https://example.com");
  });
});
