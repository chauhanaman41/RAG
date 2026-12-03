import { describe, expect, it } from "vitest";
import {
  auditPrivacyNotices,
  buildPrivacyNotices,
  buildQueryCacheKey,
  calculateShadowCostUsd,
  chunkDocument,
  clampThresholds,
  cleanExtractedText,
  createSignedSessionToken,
  detectTemplate,
  encodeSparseBm25,
  evaluateGate,
  expandNeighbors,
  extractCitedSentences,
  getConfig,
  IngestBatchSchema,
  isBlockedCountry,
  isValidCsrfOrigin,
  mmrSelect,
  parseAnswerOutput,
  resolveIpCeilings,
  rrfFuse,
  sparseDotScore,
  stripStreamingFences,
  toRetrievedSources,
  validateProviderRegister,
  validateVizGrounding,
  verifySignedSessionToken,
  VizSpecSchema,
  type CandidateChunk
} from "@inkwell/core";

describe("@inkwell/core", () => {
  it("detects and chunks all 7 templates with prev/next links, keywords, entities, and <=600 tokens", () => {
    const samples: Array<{ tpl: Parameters<typeof chunkDocument>[0]["template"]; text: string }> = [
      { tpl: "general", text: "# Intro\nHybrid retrieval pairs dense and sparse vectors.\n\n## Details\nRRF k=60 merges scores." },
      { tpl: "paper", text: "Abstract\nWe evaluate solar microgrids.\n\n1. Methodology\nEach site uses 24 kW arrays and LFP storage." },
      { tpl: "contract", text: "1.1 Scope\nProvider retains snapshots for 30 days.\n\n1.2 Termination\nRequires 45 days written notice." },
      { tpl: "qa", text: "Q1: What is the loan limit?\nA1: Graduate students may borrow 35 books.\n\nQ2: What is the fine?\nA2: $2.50 per hour." },
      { tpl: "table", text: "| Line | Riders | On-Time |\n| --- | --- | --- |\n| North | 420 | 94.2% |\n| Harbor | 310 | 91.8% |" },
      { tpl: "thread", text: "From: Alice <a@x.org>\nSubject: Pooler\n\nLatency jumped at 14:10 UTC.\n\nFrom: Bob <b@x.org>\nOn Mon, Alice wrote:\n> Latency jumped\nFixed idle_timeout to 5000 ms." },
      { tpl: "plain", text: Array.from({ length: 140 }, (_, i) => `Sentence number ${i} tracks system telemetry metrics.`).join(" ") }
    ];

    for (const s of samples) {
      const detected = detectTemplate(s.text);
      expect(detected).toBeTruthy();

      const out = chunkDocument({
        docId: `doc_${s.tpl}`,
        docTitle: `Sample ${s.tpl}`,
        docHash: "a".repeat(64),
        template: s.tpl,
        text: s.text
      });

      expect(out.chunks.length).toBeGreaterThan(0);
      for (let i = 0; i < out.chunks.length; i++) {
        const c = out.chunks[i]!;
        expect(c.token_count).toBeLessThanOrEqual(600);
        expect(c.contextual_text).toContain(`Sample ${s.tpl}`);
        expect(c.prev_id).toBe(i === 0 ? null : `${`doc_${s.tpl}`}::c${i - 1}`);
        expect(c.next_id).toBe(i === out.chunks.length - 1 ? null : `${`doc_${s.tpl}`}::c${i + 1}`);
      }
    }
  });

  it("strips control characters in Zod ingest validation", () => {
    const parsed = IngestBatchSchema.parse({
      doc_id: "d1",
      doc_title: "Bad\u0000Title",
      doc_hash: "b".repeat(64),
      total_chunks: 1,
      batch_index: 0,
      total_batches: 1,
      chunks: [
        {
          chunk_id: "d1::c0",
          doc_id: "d1",
          doc_title: "Bad\u0007Title",
          doc_hash: "b".repeat(64),
          chunk_index: 0,
          text: "Clean\u0001 text here",
          contextual_text: "[BadTitle]\nClean\u0002 text here",
          token_count: 5
        }
      ]
    });
    expect(parsed.doc_title).toBe("BadTitle");
    expect(parsed.chunks[0]!.text).toBe("Clean text here");
  });

  it("encodes sparse BM25 into 2^20 buckets and ranks matching text higher", () => {
    const q = encodeSparseBm25("Qdrant heartbeat purge");
    const hit = encodeSparseBm25("Daily cron runs Qdrant heartbeat and purge checks.");
    const miss = encodeSparseBm25("Chocolate sourdough baking instructions");

    for (const idx of q.indices) {
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(1048576);
    }
    expect(sparseDotScore(q, hit)).toBeGreaterThan(sparseDotScore(q, miss));
  });

  it("performs RRF fusion with +10% entity boost, MMR lambda 0.7, and neighbor expansion", () => {
    const makeChunk = (id: string, vec: number[], entities: string[] = [], prev: string | null = null, next: string | null = null) => ({
      chunk_id: id,
      doc_id: "d1",
      doc_title: "Doc",
      doc_hash: "c".repeat(64),
      workspace_ids: ["default"],
      kind: "chunk" as const,
      text: `Chunk ${id}`,
      contextual_text: `Chunk ${id}`,
      token_count: 100,
      heading_path: [],
      prev_id: prev,
      next_id: next,
      keywords: [],
      entities,
      dense_vector: vec,
      dense_score: 0.8
    });

    const c1 = makeChunk("c1", [1, 0, 0], ["Meridian"], null, "c2");
    const c2 = makeChunk("c2", [0.99, 0.1, 0], [], "c1", "c3");
    const c3 = makeChunk("c3", [0, 1, 0], ["Qdrant"], "c2", null);

    const fused = rrfFuse([c2, c1, c3], [c1, c2], { queryEntities: ["Meridian"] });
    expect(fused[0]!.chunk_id).toBe("c1");

    const mmr = mmrSelect(fused, [1, 0, 0], 0.7, 2);
    expect(mmr.map((m) => m.chunk_id)).toEqual(["c1", "c3"]);

    const lookup = new Map([
      ["c1", c1],
      ["c2", c2],
      ["c3", c3]
    ]);
    const expanded = expandNeighbors([c1], lookup, 3500, 1);
    expect(expanded.map((e) => e.chunk_id)).toEqual(["c1", "c2"]);
  });

  it("clamps Lab thresholds and evaluates normal, gray-band, rung 3, and rung 6 gates", () => {
    const base = getConfig().providers.rerankers.cloudflare!;
    expect(clampThresholds(0.01, base)).toMatchObject({ refuse_below: 0.05, confident_above: 0.55 });
    expect(clampThresholds(0.75, base)).toMatchObject({ refuse_below: 0.75, confident_above: 0.85 });
    expect(clampThresholds(0.95, base)).toMatchObject({ refuse_below: 0.8, confident_above: 0.9 });

    const t = clampThresholds(0.25, base);
    expect(evaluateGate({ topScore: 0.15, thresholds: t, unreranked: false, denseRefuseBelow: 0.42, bm25Only: false })).toBe("refuse");
    expect(evaluateGate({ topScore: 0.35, thresholds: t, unreranked: false, denseRefuseBelow: 0.42, bm25Only: false, alreadyRetried: false })).toBe("retry");
    expect(evaluateGate({ topScore: 0.35, thresholds: t, unreranked: false, denseRefuseBelow: 0.42, bm25Only: false, alreadyRetried: true })).toBe("proceed");
    expect(evaluateGate({ topScore: 0.65, thresholds: t, unreranked: false, denseRefuseBelow: 0.42, bm25Only: false })).toBe("proceed");
    expect(evaluateGate({ topScore: 0.3, thresholds: t, unreranked: true, denseRefuseBelow: 0.42, bm25Only: false })).toBe("refuse");
    expect(evaluateGate({ topScore: 0.9, thresholds: t, unreranked: false, denseRefuseBelow: 0.42, bm25Only: true })).toBe("passages_only");
  });

  it("parses fuzzed LLM output and rejects ungrounded numeric visuals", () => {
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
      JSON.stringify({ answerable: "yes", confidence: 0.92, follow_ups: ["What about Q3?"] }),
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
        score: 0.9,
        dense_score: 0.9,
        sparse_score: 1,
        rrf_score: 0.03,
        rerank_score: 0.9,
        highlight_start: 0,
        highlight_end: 20,
        match_type: "retrieved" as const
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

  it("isolates exact-hash cache keys across mode, preset, workspace, and thresholds", async () => {
    const base = {
      sessionId: "s1",
      workspaceId: "default",
      docIds: ["d1"],
      chunkVersionHash: "1",
      mode: "standard" as const,
      preset: "balanced" as const,
      reranker: "bge-reranker-base",
      llm: "gemini-2.5-flash",
      refuseBelow: 0.25,
      confidentAbove: 0.55,
      question: "What is the SLA?"
    };
    const k1 = await buildQueryCacheKey(base);
    const kNorm = await buildQueryCacheKey({ ...base, question: "  what  is the  SLA? " });
    const kMode = await buildQueryCacheKey({ ...base, mode: "private" });
    const kThresh = await buildQueryCacheKey({ ...base, refuseBelow: 0.35 });

    expect(k1).toBe(kNorm);
    expect(k1).not.toBe(kMode);
    expect(k1).not.toBe(kThresh);
  });

  it("enforces EEA/UK/CH geo-block, CSRF origin checks, HMAC cookies, and NAT 20% caps", async () => {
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

    expect(resolveIpCeilings("1.2.3.4").queryNeuronsDay).toBe(150);
  });

  it("gates privacy notices strictly on register status and 90-day freshness", () => {
    const cfg = getConfig().providers;
    expect(validateProviderRegister(cfg).valid).toBe(true);
    const notices = buildPrivacyNotices(cfg);
    expect(auditPrivacyNotices(notices, cfg).valid).toBe(true);
    expect(notices.all_modes).not.toContain("no-training");

    const poisoned = { ...notices, standard: "Inference uses Google Gemini (no-training guaranteed)." };
    expect(auditPrivacyNotices(poisoned, cfg).valid).toBe(false);

    const staleCfg = structuredClone(cfg);
    staleCfg.providers[0]!.training_policy = "no-training";
    staleCfg.providers[0]!.checked_on = "2020-01-01";
    expect(validateProviderRegister(staleCfg).valid).toBe(false);
  });

  it("computes shadow USD cost while actual cost remains 0", () => {
    const usd = calculateShadowCostUsd([
      { model: "gemini-2.5-flash", input_tokens: 10000, output_tokens: 1000 }
    ]);
    expect(usd).toBeGreaterThan(0);
    expect(getConfig().pricing.actual_cost_usd).toBe(0);
  });

  it("cleans PDF soft-hyphens and preserves code blocks and Markdown tables without dropping symbol-heavy lines", () => {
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

    const tableOut = chunkDocument({
      docId: "t1",
      docTitle: "Transit Metrics",
      docHash: "d".repeat(64),
      template: "table",
      text: "| Line | On-Time % |\n| --- | --- |\n| Valley Shuttle | 96.5 |"
    });
    expect(tableOut.chunks[0]!.text).toContain("| Valley Shuttle | 96.5 |");
    expect(tableOut.chunks[0]!.contextual_text).toContain("Row 1: Line = Valley Shuttle, On-Time % = 96.5.");
  });

  it("suppresses streaming viz/json fences and verifies only sentences with [n] citations", () => {
    const streaming = "Here is a summary intro.\n\nRevenue grew to $450k [1].\n```viz\n{\"type\":\"bar\"";
    const s = stripStreamingFences(streaming);
    expect(s.sketchingViz).toBe(true);
    expect(s.prose).not.toContain("```viz");
    expect(s.prose).not.toContain("\"type\"");

    const parsed = parseAnswerOutput(`${streaming},"title":"Rev","items":[{"label":"A","value":1},{"label":"B","value":2}]}\n\`\`\`\n\`\`\``);
    expect(parsed.markdown).not.toContain("```");
    expect(parsed.viz?.type).toBe("bar");

    const cited = extractCitedSentences(
      "Welcome to the overview without citations. Next, uptime reached 99.4% [1]. Costs stayed flat [2]."
    );
    expect(cited.length).toBe(2);
    expect(cited.every((c) => c.citations.length > 0)).toBe(true);
  });

  it("marks neighbor-expanded chunks with match_type='neighbor' and avoids dense=0.00", () => {
    const base = {
      doc_id: "d1",
      doc_title: "Doc",
      doc_hash: "e".repeat(64),
      workspace_ids: ["default"],
      kind: "chunk" as const,
      token_count: 100,
      heading_path: [],
      keywords: [],
      entities: []
    };
    const c1: CandidateChunk = { ...base, chunk_id: "c1", text: "Primary hit text.", contextual_text: "Primary", prev_id: null, next_id: "c2", dense_score: 0.85, rerank_score: 0.78 };
    const c2: CandidateChunk = { ...base, chunk_id: "c2", text: "Adjacent neighbor context.", contextual_text: "Neighbor", prev_id: "c1", next_id: null };
    const expanded = expandNeighbors([c1], new Map<string, CandidateChunk>([["c1", c1], ["c2", c2]]), 3500, 1);
    const sources = toRetrievedSources(expanded, "primary hit");

    expect(sources[0]!.match_type).toBe("retrieved");
    expect(sources[1]!.match_type).toBe("neighbor");
    expect(sources[1]!.expanded_from).toBe(1);
    expect(sources[1]!.why).toBe("Expanded from [1]");
    expect(sources[1]!.why).not.toContain("dense=0.00");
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

    // Empty or dangling flow edge fails grounding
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
});
