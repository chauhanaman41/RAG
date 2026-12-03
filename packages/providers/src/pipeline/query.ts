import {
  buildQueryCacheKey,
  calculateShadowCostUsd,
  GEO_BLOCK_MESSAGE,
  getConfig,
  isBlockedCountry,
  parseAnswerOutput,
  sanitizeErrorMessage,
  tokenizeWords,
  validateVizGrounding,
  type QueryRequest,
  type RetrievedSource,
  type SSEEvent
} from "@inkwell/core";
import type { ProviderRouter } from "../router";
import type { LLMClient } from "../types";

function scorePageMatch(text: string, queryTerms: string[]): number {
  if (queryTerms.length === 0) return 0.5;
  const lower = text.toLowerCase();
  let hits = 0;
  for (const term of queryTerms) {
    if (lower.includes(term)) hits++;
  }
  return hits / queryTerms.length;
}

export async function* runQueryPipeline(params: {
  router: ProviderRouter;
  sessionId: string;
  ip: string;
  countryCode?: string | null;
  request: QueryRequest;
}): AsyncIterable<SSEEvent> {
  const { router, sessionId, ip, countryCode, request } = params;
  const cfg = getConfig();
  const limits = cfg.limits;
  const startedAt = Date.now();
  let ttftMs: number | null = null;
  let llmCallsUsed = 0;

  yield { type: "stage.start", stage: "guard", ts: Date.now() };
  if (isBlockedCountry(countryCode)) {
    yield {
      type: "error",
      code: "GEO_BLOCKED",
      message: GEO_BLOCK_MESSAGE,
      retryable: false
    };
    return;
  }

  const burst = await router.state.checkSlidingWindow(
    `burst:q:${ip}`,
    limits.per_ip.queries_per_min,
    60
  );
  if (!burst.allowed) {
    yield {
      type: "error",
      code: "RATE_LIMITED",
      message: "Query rate limit reached (10 queries/min). Please wait a moment.",
      retryable: true
    };
    return;
  }

  await router.state.touchSession(
    sessionId,
    limits.session_advisory.ttl_days,
    limits.session_advisory.touch_debounce_seconds
  );
  const session = await router.state.getSessionMeta(sessionId);
  const workspace =
    session?.workspaces.find((w) => w.id === request.workspace) ?? session?.workspaces[0];
  const workspaceId = workspace?.id ?? request.workspace;
  yield { type: "stage.end", stage: "guard", ms: Date.now() - startedAt, ts: Date.now() };

  const wsDocs = (session?.documents ?? []).filter((d) =>
    d.workspace_ids.includes(workspaceId)
  );
  if (wsDocs.length === 0) {
    yield {
      type: "router",
      mode: "standard",
      llm_provider: "none",
      llm_model: "none",
      reranker: "none",
      degraded_rung: 1
    };
    yield { type: "sources", sources: [] };
    yield {
      type: "answer.delta",
      delta: "No documents are loaded in this notebook workspace yet. Paste or upload a source first."
    };
    yield {
      type: "done",
      answerable: "no",
      confidence: 1,
      follow_ups: [],
      llm_calls_used: 0,
      actual_cost_usd: 0,
      shadow_cost_usd: 0,
      cache_hit: false,
      degraded_rung: 1,
      total_ms: Date.now() - startedAt,
      ttft_ms: Date.now() - startedAt
    };
    return;
  }

  const retrieveStart = Date.now();
  yield { type: "stage.start", stage: "retrieve", ts: retrieveStart };

  const storedContents = await Promise.all(
    wsDocs.map((d) => router.state.getDocumentContent(sessionId, d.id || d.doc_id))
  );

  const qTerms = [...new Set(tokenizeWords(request.q))];
  const pagePassages: Array<{
    docId: string;
    docTitle: string;
    page: number;
    text: string;
    score: number;
  }> = [];

  for (let i = 0; i < wsDocs.length; i++) {
    const meta = wsDocs[i]!;
    const content = storedContents[i];
    if (!content) continue;
    const pageNums = Object.keys(content.pages).sort((a, b) => Number(a) - Number(b));
    for (const key of pageNums) {
      const pText = content.pages[key] ?? "";
      if (!pText.trim()) continue;
      pagePassages.push({
        docId: meta.id || meta.doc_id,
        docTitle: meta.title || meta.doc_title,
        page: Number(key),
        text: pText,
        score: scorePageMatch(pText, qTerms)
      });
    }
  }

  const ranked = [...pagePassages].sort((a, b) => b.score - a.score || a.page - b.page);
  const topPassages = ranked.slice(0, 6);
  const sources: RetrievedSource[] = topPassages.map((p, idx) => ({
    index: idx + 1,
    chunk_id: `${p.docId}::p${p.page}`,
    doc_id: p.docId,
    doc_title: p.docTitle,
    text: p.text,
    heading_path: [`Page ${p.page}`],
    page: p.page,
    bbox: null,
    score: Number(p.score.toFixed(2)),
    dense_score: 0,
    sparse_score: Number(p.score.toFixed(2)),
    rrf_score: 0,
    rerank_score: null,
    highlight_start: 0,
    highlight_end: Math.min(p.text.length, 200),
    match_type: "retrieved",
    why: `page=${p.page}, match=${Math.round(p.score * 100)}%`
  }));
  yield { type: "stage.end", stage: "retrieve", ms: Date.now() - retrieveStart, ts: Date.now() };

  const llmChain = await router.selectLlmChain("standard", 4500);
  const provisional = llmChain[0];
  const cacheKey = await buildQueryCacheKey({
    sessionId,
    workspaceId,
    docIds: wsDocs.map((d) => d.id || d.doc_id),
    chunkVersionHash: String(session?.chunk_version ?? 1),
    mode: "standard",
    preset: request.preset,
    reranker: "direct",
    llm: provisional?.model ?? "none",
    refuseBelow: 0,
    confidentAbove: 1,
    question: request.q
  });

  if (provisional) {
    const cached = await router.state.getJson<{ events: SSEEvent[] }>(cacheKey);
    if (cached && Array.isArray(cached.events)) {
      for (const ev of cached.events) {
        if (ev.type === "done") {
          yield { ...ev, cache_hit: true, llm_calls_used: 0, total_ms: Date.now() - startedAt };
        } else {
          yield ev;
        }
      }
      return;
    }
  }

  if (llmChain.length === 0) {
    yield {
      type: "router",
      mode: "standard",
      llm_provider: "none",
      llm_model: "none",
      reranker: "keyword-pages",
      degraded_rung: 5,
      banner: "No LLM API keys are configured on this server; showing matched source pages."
    };
    yield { type: "sources", sources, passages_only: true };
    yield {
      type: "answer.delta",
      delta:
        sources.length > 0
          ? `Showing top ${sources.length} matched page(s) in the Sources panel.`
          : "No matched pages found."
    };
    yield {
      type: "done",
      answerable: "partial",
      confidence: 0.3,
      follow_ups: [],
      llm_calls_used: 0,
      actual_cost_usd: 0,
      shadow_cost_usd: 0,
      cache_hit: false,
      degraded_rung: 5,
      total_ms: Date.now() - startedAt,
      ttft_ms: Date.now() - startedAt
    };
    return;
  }

  const cacheable: SSEEvent[] = [];
  const rec = (ev: SSEEvent) => {
    cacheable.push(ev);
    return ev;
  };

  yield rec({ type: "sources", sources });
  const genStart = Date.now();
  yield { type: "stage.start", stage: "generate", ts: genStart };
  llmCallsUsed = 1;

  const docInventory = wsDocs
    .map(
      (d) =>
        `- "${d.title || d.doc_title}" (pages: ${d.page_count ?? "N/A"}, chars: ${d.char_count ?? 0})`
    )
    .join("\n");
  const fullContext = storedContents
    .map((c) => {
      if (!c) return "";
      const pageEntries = Object.keys(c.pages)
        .sort((a, b) => Number(a) - Number(b))
        .map((p) => `[Document: ${c.title} | Page ${p}]\n${c.pages[p]}`)
        .join("\n\n");
      return pageEntries;
    })
    .filter(Boolean)
    .join("\n\n---\n\n");

  const systemPrompt = [
    "You are Inkwell, a grounded research assistant.",
    "Answer ONLY using the provided documents and document inventory.",
    "Cite supporting sources inline using [1], [2], etc. matching the source numbers provided.",
    "If the answer is not in the provided documents, state clearly that it is not found in the uploaded documents.",
    'End with a fenced ```json block: {"answerable":"yes|partial|no","confidence":0.0-1.0,"follow_ups":[]}.'
  ].join("\n");

  const srcList = sources
    .map((s) => `<source index="${s.index}" doc="${s.doc_title}" page="${s.page}">\n${s.text.slice(0, 1200)}\n</source>`)
    .join("\n\n");

  const userPrompt = `Workspace Documents Metadata:\n${docInventory}\n\nIndexed Source References:\n${srcList}\n\nFull Workspace Text:\n${fullContext.slice(0, 180_000)}\n\nQuestion: ${request.q}`;

  let rawAnswer = "";
  let streamed = false;
  let activeLlm: LLMClient | null = null;
  const usages: Array<{ provider: string; model: string; input_tokens: number; output_tokens: number; reasoning_tokens: number; neurons_used: number }> = [];

  for (const llm of llmChain) {
    try {
      activeLlm = llm;
      for await (const chunk of llm.streamChat({
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
        maxTokens: 1200,
        temperature: 0.2
      })) {
        if (chunk.delta) {
          if (!streamed) {
            ttftMs = Date.now() - startedAt;
            streamed = true;
            yield rec({
              type: "router",
              mode: "standard",
              llm_provider: llm.id,
              llm_model: llm.model,
              reranker: "direct",
              degraded_rung: 1
            });
          }
          rawAnswer += chunk.delta;
          yield rec({ type: "answer.delta", delta: chunk.delta });
        }
        if (chunk.usage) {
          const item = { ...chunk.usage, provider: llm.id, model: llm.model, neurons_used: 0 };
          usages.push(item);
          yield rec({ type: "usage", usage: item });
        }
      }
      router.recordSuccess(`llm:${llm.id}`);
      break;
    } catch {
      router.recordFailure(`llm:${llm.id}`);
      if (streamed) break;
    }
  }

  yield { type: "stage.end", stage: "generate", ms: Date.now() - genStart, ts: Date.now() };
  if (!activeLlm || !streamed) {
    yield {
      type: "error",
      code: "LLM_FAILED",
      message: sanitizeErrorMessage(new Error("LLM provider failed or quota exhausted")),
      retryable: true
    };
    return;
  }

  const parsed = parseAnswerOutput(rawAnswer);
  if (parsed.viz && validateVizGrounding(parsed.viz, sources).grounded) {
    yield rec({ type: "viz", viz: parsed.viz, grounded: true });
  }
  const doneEv: SSEEvent = {
    type: "done",
    answerable: parsed.meta.answerable,
    confidence: parsed.meta.confidence,
    follow_ups: [],
    llm_calls_used: llmCallsUsed,
    actual_cost_usd: 0,
    shadow_cost_usd: calculateShadowCostUsd(usages),
    cache_hit: false,
    degraded_rung: 1,
    total_ms: Date.now() - startedAt,
    ttft_ms: ttftMs
  };
  yield rec(doneEv);
  await router.state.setJson(cacheKey, { events: cacheable }, limits.payload_bounds.cache_ttl_seconds);
}
