import fs from "node:fs";
import path from "node:path";
import {
  chunkDocument,
  encodeSparseBm25,
  evaluateGate,
  getConfig,
  mmrSelect,
  rrfFuse,
  sha256Hex,
  type CandidateChunk,
  type TemplateId
} from "@inkwell/core";
import {
  ProviderRouter,
  runIngestPipeline,
  runQueryPipeline
} from "@inkwell/providers";

interface GoldenDoc {
  doc_id: string;
  doc_title: string;
  template: TemplateId;
  text: string;
}

interface GoldenQuestion {
  id: string;
  kind: "factual" | "overview" | "unanswerable";
  q: string;
  expected_doc: string | null;
  expected_terms: string[];
  answerable: boolean;
}

async function main() {
  const gsPath = path.resolve(process.cwd(), "eval/golden_set.json");
  const golden = JSON.parse(fs.readFileSync(gsPath, "utf8")) as {
    documents: GoldenDoc[];
    questions: GoldenQuestion[];
  };

  const router = new ProviderRouter();
  const sessionId = "eval_session_golden";
  const ip = "127.0.0.1";

  // 1. Ingest golden corpus
  for (const doc of golden.documents) {
    const hash = await sha256Hex(doc.text);
    const { chunks } = chunkDocument({
      docId: doc.doc_id,
      docTitle: doc.doc_title,
      docHash: hash,
      workspaceId: "default",
      template: doc.template,
      text: doc.text
    });
    for await (const _ev of runIngestPipeline({
      router,
      sessionId,
      ip,
      batch: {
        doc_id: doc.doc_id,
        doc_title: doc.doc_title,
        doc_hash: hash,
        workspace_id: "default",
        template: doc.template,
        total_chunks: chunks.length,
        batch_index: 0,
        total_batches: 1,
        chunks
      }
    })) {
      // consume stream
    }
  }

  // 2. Measure Recall@6 & Rung 3 G5 refusal across all 55 questions
  const cfg = getConfig();
  let answerableCount = 0;
  let recallHits = 0;
  let unanswerableCount = 0;
  let normalRefused = 0;
  let rung3Refused = 0;
  const latencies: number[] = [];

  for (const item of golden.questions) {
    const t0 = Date.now();
    const emb = await router.embedder.embed([item.q]);
    const qVec = emb.vectors[0] ?? [];
    const hybrid = await router.vector.searchHybrid({
      sessionId,
      workspaceId: "default",
      denseVector: qVec,
      sparseVector: encodeSparseBm25(item.q),
      denseTopK: 40,
      sparseTopK: 40
    });
    const fused = rrfFuse(hybrid.dense, hybrid.sparse);
    const mmr = mmrSelect(fused, qVec, 0.7, 20);
    const rrClient = (await router.selectRerankChain("standard"))[0];
    let topRerank = 0;
    let ranked: CandidateChunk[] = mmr;
    if (rrClient && mmr.length > 0) {
      const rr = await rrClient.rerank(
        item.q,
        mmr.map((c) => c.text)
      );
      ranked = mmr
        .map((c, idx) => ({ ...c, rerank_score: rr.scores[idx] ?? 0 }))
        .sort((a, b) => (b.rerank_score ?? 0) - (a.rerank_score ?? 0));
      topRerank = ranked[0]?.rerank_score ?? 0;
    }
    const topDense = Math.max(...mmr.map((c) => c.dense_score ?? 0), 0);
    latencies.push(Date.now() - t0);

    if (item.answerable) {
      answerableCount++;
      const top6 = ranked.slice(0, 6);
      if (item.expected_doc && top6.some((c) => c.doc_id === item.expected_doc)) {
        recallHits++;
      }
    } else {
      unanswerableCount++;
      const thresh = cfg.providers.rerankers[rrClient?.id ?? "local"]!;
      const normalDecision = evaluateGate({
        topScore: topRerank,
        thresholds: thresh,
        unreranked: false,
        denseRefuseBelow: cfg.providers.dense_refuse_below,
        bm25Only: false
      });
      const rung3Decision = evaluateGate({
        topScore: topDense,
        thresholds: thresh,
        unreranked: true,
        denseRefuseBelow: cfg.providers.dense_refuse_below,
        bm25Only: false
      });
      if (normalDecision === "refuse") normalRefused++;
      if (rung3Decision === "refuse") rung3Refused++;
    }
  }

  // 3. Optional live LLM sample check when --live-llm passed
  let liveSample: Record<string, unknown> | null = null;
  if (process.argv.includes("--live-llm")) {
    const q = golden.questions[0]!;
    let llmCalls = 0;
    let text = "";
    for await (const ev of runQueryPipeline({
      router,
      sessionId,
      ip,
      request: {
        q: q.q,
        workspace: "default",
        thread: "ask",
        history: [],
        preset: "balanced",
        pinned_doc_ids: [],
        mode: "standard"
      }
    })) {
      if (ev.type === "answer.delta") text += ev.delta;
      if (ev.type === "done") llmCalls = ev.llm_calls_used;
    }
    liveSample = { question: q.q, llm_calls_used: llmCalls, sample_len: text.length };
  }

  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;

  console.log(
    JSON.stringify(
      {
        total_questions: golden.questions.length,
        answerable_count: answerableCount,
        recall_at_6: Number((recallHits / Math.max(1, answerableCount)).toFixed(3)),
        unanswerable_count: unanswerableCount,
        g5_normal_refusal_rate: Number((normalRefused / Math.max(1, unanswerableCount)).toFixed(3)),
        g5_rung3_refusal_rate: Number((rung3Refused / Math.max(1, unanswerableCount)).toFixed(3)),
        retrieval_p50_ms: p50,
        retrieval_p95_ms: p95,
        live_sample: liveSample
      },
      null,
      2
    )
  );
}

void main();
