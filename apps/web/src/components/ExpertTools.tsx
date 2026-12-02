"use client";

import { useState } from "react";
import {
  TEMPLATES,
  type CandidateChunk,
  type LabParams,
  type PresetId,
  type RetrievedSource,
  type TemplateId
} from "@inkwell/core";
import type { QueryRunState } from "@/lib/sse-reducer";

interface ExpertToolsProps {
  workspaceId: string;
  queryState: QueryRunState;
  labParams: LabParams;
  onChangeLab: (next: LabParams) => void;
  onRunCompare: (presetA: PresetId, presetB: PresetId) => Promise<void>;
  compareResult: {
    a: { label: string; ms: number; calls: number; topScore: number };
    b: { label: string; ms: number; calls: number; topScore: number };
  } | null;
  onChunksChanged: () => Promise<void>;
  activeTab: "timing" | "lab" | "chunks" | "status";
}

export function ExpertTools({
  workspaceId,
  queryState,
  labParams,
  onChangeLab,
  onRunCompare,
  compareResult,
  onChunksChanged,
  activeTab
}: ExpertToolsProps) {
  const [chunks, setChunks] = useState<CandidateChunk[]>([]);
  const [loadedWs, setLoadedWs] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [testQuery, setTestQuery] = useState("");
  const [testResults, setTestResults] = useState<RetrievedSource[]>([]);
  const [rechunkTpl, setRechunkTpl] = useState<TemplateId>("general");
  const [ownerToken, setOwnerToken] = useState("");
  const [providerStatus, setProviderStatus] = useState<Record<string, unknown> | null>(null);
  const [compareA, setCompareA] = useState<PresetId>("fast");
  const [compareB, setCompareB] = useState<PresetId>("balanced");

  const loadChunks = async () => {
    const res = await fetch(`/api/chunks?workspace=${encodeURIComponent(workspaceId)}`);
    if (res.ok) {
      const json = (await res.json()) as { chunks: CandidateChunk[] };
      setChunks(json.chunks);
      setLoadedWs(workspaceId);
    }
  };

  if (activeTab === "chunks" && loadedWs !== workspaceId) {
    void loadChunks();
  }

  const runTestRetrieval = async () => {
    if (!testQuery.trim()) return;
    const res = await fetch(
      `/api/chunks?workspace=${encodeURIComponent(workspaceId)}&test_q=${encodeURIComponent(testQuery)}`
    );
    if (res.ok) {
      const json = (await res.json()) as { results: RetrievedSource[] };
      setTestResults(json.results);
    }
  };

  const patchChunk = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/chunks", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (res.ok) {
      setEditingId(null);
      await loadChunks();
      await onChunksChanged();
    }
  };

  const deleteChunk = async (chunkId: string) => {
    const res = await fetch(`/api/chunks?chunk_id=${encodeURIComponent(chunkId)}`, {
      method: "DELETE"
    });
    if (res.ok) {
      await loadChunks();
      await onChunksChanged();
    }
  };

  const loadStatus = async () => {
    const headers: Record<string, string> = {};
    if (ownerToken.trim()) headers.Authorization = `Bearer ${ownerToken.trim()}`;
    const res = await fetch("/api/providers", { headers });
    if (res.ok) setProviderStatus(await res.json());
  };

  if (activeTab === "status" && !providerStatus) {
    void loadStatus();
  }

  const totalInput = queryState.usage.reduce((a, u) => a + u.input_tokens, 0);
  const totalOutput = queryState.usage.reduce((a, u) => a + u.output_tokens, 0);
  const totalReasoning = queryState.usage.reduce((a, u) => a + u.reasoning_tokens, 0);
  const totalNeurons = queryState.usage.reduce((a, u) => a + u.neurons_used, 0);

  return (
    <section aria-label="Expert tools" style={{ display: "grid", gap: 12 }}>
      {activeTab === "timing" && (
        <div style={{ display: "grid", gap: 10 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div className="info-box">
              <div className="muted">Actual Cost</div>
              <strong className="mono">${(queryState.done?.actual_cost_usd ?? 0).toFixed(2)}</strong>
            </div>
            <div className="info-box">
              <div className="muted">Shadow Cost</div>
              <strong className="mono">${(queryState.done?.shadow_cost_usd ?? 0).toFixed(6)}</strong>
            </div>
            <div className="info-box">
              <div className="muted">LLM Calls (G8)</div>
              <strong className="mono">{queryState.done?.llm_calls_used ?? 0}</strong>
            </div>
            <div className="info-box">
              <div className="muted">Neurons / TTFT</div>
              <strong className="mono">{totalNeurons}n / {queryState.done?.ttft_ms ?? "-"}ms</strong>
            </div>
          </div>

          <div className="info-box">
            <div className="muted">Tokens (Input / Output / Reasoning)</div>
            <strong className="mono">{totalInput} / {totalOutput} / {totalReasoning}</strong>
          </div>

          {queryState.stages.length > 0 && (
            <div className="card">
              <div className="muted" style={{ marginBottom: 8 }}>Stage Waterfall</div>
              {queryState.stages.map((st) => {
                const maxMs = Math.max(...queryState.stages.map((s) => s.ms ?? 1), 1);
                const pct = Math.max(8, Math.round(((st.ms ?? 10) / maxMs) * 100));
                return (
                  <div key={st.stage} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <span style={{ width: 76, fontSize: "0.8rem" }}>{st.stage}</span>
                    <div style={{ flex: 1, background: "var(--surface-alt)", borderRadius: 6, height: 10 }}>
                      <div style={{ width: `${pct}%`, background: "var(--accent)", height: "100%", borderRadius: 6 }} />
                    </div>
                    <span className="mono muted" style={{ width: 58, textAlign: "right", fontSize: "0.78rem" }}>
                      {st.ms ?? "..."}ms
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {activeTab === "lab" && (
        <div style={{ display: "grid", gap: 12 }}>
          <div className="card" style={{ display: "grid", gap: 10 }}>
            <label>
              <span className="muted">refuse_below: <span className="mono">{(labParams.refuse_below ?? 0.25).toFixed(2)}</span></span>
              <input
                type="range"
                min="0.05"
                max="0.80"
                step="0.05"
                value={labParams.refuse_below ?? 0.25}
                onChange={(e) => onChangeLab({ ...labParams, refuse_below: Number(e.target.value) })}
                className="field"
              />
            </label>
            <label>
              <span className="muted">MMR lambda: <span className="mono">{(labParams.mmr_lambda ?? 0.7).toFixed(2)}</span></span>
              <input
                type="range"
                min="0.1"
                max="1.0"
                step="0.1"
                value={labParams.mmr_lambda ?? 0.7}
                onChange={(e) => onChangeLab({ ...labParams, mmr_lambda: Number(e.target.value) })}
                className="field"
              />
            </label>
            <label>
              <span className="muted">Top-k rerank keep: <span className="mono">{labParams.rerank_keep ?? 6}</span></span>
              <input
                type="range"
                min="2"
                max="12"
                step="1"
                value={labParams.rerank_keep ?? 6}
                onChange={(e) => onChangeLab({ ...labParams, rerank_keep: Number(e.target.value) })}
                className="field"
              />
            </label>
            <label>
              <span className="muted">Rung 3 dense_refuse_below: <span className="mono">{(labParams.dense_refuse_below ?? 0.42).toFixed(2)}</span></span>
              <input
                type="range"
                min="0.10"
                max="0.80"
                step="0.02"
                value={labParams.dense_refuse_below ?? 0.42}
                onChange={(e) => onChangeLab({ ...labParams, dense_refuse_below: Number(e.target.value) })}
                className="field"
              />
            </label>
          </div>

          <div className="card">
            <strong style={{ fontSize: "0.9rem" }}>Compare Presets (Slope Chart)</strong>
            <div className="pill-row" style={{ marginTop: 8 }}>
              <select aria-label="Compare preset A" value={compareA} onChange={(e) => setCompareA(e.target.value as PresetId)} className="field" style={{ width: "auto" }}>
                <option value="fast">Fast</option>
                <option value="balanced">Balanced</option>
                <option value="thorough">Thorough</option>
              </select>
              <span className="muted">vs</span>
              <select aria-label="Compare preset B" value={compareB} onChange={(e) => setCompareB(e.target.value as PresetId)} className="field" style={{ width: "auto" }}>
                <option value="balanced">Balanced</option>
                <option value="fast">Fast</option>
                <option value="thorough">Thorough</option>
              </select>
              <button type="button" className="btn btn-primary" onClick={() => void onRunCompare(compareA, compareB)}>
                Compare
              </button>
            </div>
            {compareResult && (
              <svg viewBox="0 0 320 110" style={{ width: "100%", maxWidth: 320, marginTop: 10 }} role="img" aria-label="Compare slope chart">
                <line x1="65" y1="20" x2="65" y2="90" stroke="#9CA3AF" strokeWidth="1" />
                <line x1="255" y1="20" x2="255" y2="90" stroke="#9CA3AF" strokeWidth="1" />
                <line
                  x1="65"
                  y1={85 - Math.round(compareResult.a.topScore * 60)}
                  x2="255"
                  y2={85 - Math.round(compareResult.b.topScore * 60)}
                  stroke="#2563EB"
                  strokeWidth="3"
                />
                <text x="60" y="15" textAnchor="end" fontSize="11">{compareResult.a.label}</text>
                <text x="260" y="15" textAnchor="start" fontSize="11">{compareResult.b.label}</text>
                <text x="60" y="104" textAnchor="end" fontSize="10">
                  {compareResult.a.topScore.toFixed(2)} ({compareResult.a.ms}ms)
                </text>
                <text x="260" y="104" textAnchor="start" fontSize="10">
                  {compareResult.b.topScore.toFixed(2)} ({compareResult.b.ms}ms)
                </text>
              </svg>
            )}
          </div>
        </div>
      )}

      {activeTab === "chunks" && (
        <div style={{ display: "grid", gap: 10 }}>
          <div className="pill-row">
            <input
              type="text"
              className="field"
              style={{ flex: 1 }}
              placeholder="Test retrieval query without LLM..."
              aria-label="Test retrieval query"
              value={testQuery}
              onChange={(e) => setTestQuery(e.target.value)}
            />
            <button type="button" className="btn btn-primary" onClick={() => void runTestRetrieval()}>
              Test
            </button>
          </div>

          <button type="button" className="btn" onClick={() => void loadChunks()}>
            Refresh Chunks
          </button>

          {testResults.length > 0 && (
            <div className="info-box">
              <strong>Top Retrieval Matches:</strong>
              <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                {testResults.map((r) => (
                  <li key={r.chunk_id}>
                    <code className="mono">{r.chunk_id}</code> ({r.why}): {r.text.slice(0, 100)}…
                  </li>
                ))}
              </ul>
            </div>
          )}

          {chunks.length === 0 ? (
            <p className="muted">No chunks in current workspace.</p>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              <div className="pill-row">
                <select
                  aria-label="Re-chunk template"
                  className="field"
                  style={{ width: "auto" }}
                  value={rechunkTpl}
                  onChange={(e) => setRechunkTpl(e.target.value as TemplateId)}
                >
                  {Object.values(TEMPLATES).map((t) => (
                    <option key={t.id} value={t.id}>{t.label}</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    chunks[0] &&
                    void patchChunk({
                      action: "rechunk",
                      doc_id: chunks[0].doc_id,
                      template: rechunkTpl
                    })
                  }
                >
                  Re-chunk Doc
                </button>
              </div>

              {chunks.map((c, idx) => (
                <div key={c.chunk_id} className="card" style={{ padding: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    <strong className="mono" style={{ fontSize: "0.8rem" }}>{c.chunk_id} ({c.token_count} tok)</strong>
                    <div className="pill-row">
                      <button
                        type="button"
                        className="btn"
                        style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.78rem" }}
                        onClick={() => {
                          setEditingId(c.chunk_id);
                          setEditDraft(c.text);
                        }}
                      >
                        Edit
                      </button>
                      {chunks[idx + 1] && (
                        <button
                          type="button"
                          className="btn"
                          style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.78rem" }}
                          onClick={() =>
                            void patchChunk({
                              action: "merge",
                              chunk_id: c.chunk_id,
                              next_chunk_id: chunks[idx + 1]!.chunk_id
                            })
                          }
                        >
                          Merge
                        </button>
                      )}
                      {c.text.length > 40 && (
                        <button
                          type="button"
                          className="btn"
                          style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.78rem" }}
                          onClick={() =>
                            void patchChunk({
                              action: "split",
                              chunk_id: c.chunk_id,
                              split_at: Math.floor(c.text.length / 2)
                            })
                          }
                        >
                          Split
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.78rem" }}
                        onClick={() => void deleteChunk(c.chunk_id)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                  {editingId === c.chunk_id ? (
                    <div style={{ marginTop: 8, display: "grid", gap: 8 }}>
                      <textarea
                        rows={4}
                        className="field"
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                      />
                      <div className="pill-row">
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => void patchChunk({ action: "edit", chunk_id: c.chunk_id, text: editDraft })}
                        >
                          Save
                        </button>
                        <button type="button" className="btn" onClick={() => setEditingId(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="muted" style={{ margin: "6px 0 0", fontSize: "0.82rem" }}>
                      {c.text.slice(0, 200)}{c.text.length > 200 ? "…" : ""}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === "status" && (
        <div style={{ display: "grid", gap: 10 }}>
          <div className="pill-row">
            <input
              type="password"
              className="field"
              style={{ flex: 1 }}
              placeholder="Optional owner CRON_SECRET"
              aria-label="Owner cron secret"
              value={ownerToken}
              onChange={(e) => setOwnerToken(e.target.value)}
            />
            <button type="button" className="btn" onClick={() => void loadStatus()}>
              Refresh Status
            </button>
          </div>
          {providerStatus && (
            <>
              {Boolean(providerStatus.cron_stale) && (
                <div className="banner banner-warn" role="alert">
                  Qdrant heartbeat / purge cron is stale (&gt;36h since last_heartbeat_at).
                </div>
              )}
              <pre
                tabIndex={0}
                role="region"
                aria-label="Provider status JSON"
                className="mono"
                style={{
                  margin: 0,
                  overflowX: "auto",
                  background: "var(--surface-alt)",
                  padding: 10,
                  borderRadius: 8,
                  fontSize: "0.76rem"
                }}
              >
                {JSON.stringify(providerStatus, null, 2)}
              </pre>
            </>
          )}
        </div>
      )}
    </section>
  );
}
