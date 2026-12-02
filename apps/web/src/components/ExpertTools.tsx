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
}

export function ExpertTools({
  workspaceId,
  queryState,
  labParams,
  onChangeLab,
  onRunCompare,
  compareResult,
  onChunksChanged
}: ExpertToolsProps) {
  const [tab, setTab] = useState<"timing" | "lab" | "chunks" | "status">("timing");
  const [chunks, setChunks] = useState<CandidateChunk[]>([]);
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
    }
  };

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

  const totalInput = queryState.usage.reduce((a, u) => a + u.input_tokens, 0);
  const totalOutput = queryState.usage.reduce((a, u) => a + u.output_tokens, 0);
  const totalReasoning = queryState.usage.reduce((a, u) => a + u.reasoning_tokens, 0);
  const totalNeurons = queryState.usage.reduce((a, u) => a + u.neurons_used, 0);

  return (
    <section className="card" style={{ marginTop: 16 }} aria-label="Expert tools">
      <div className="pill-row" role="tablist" aria-label="Expert panels">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "timing"}
          className={`btn ${tab === "timing" ? "btn-primary" : ""}`}
          onClick={() => setTab("timing")}
        >
          Timing &amp; Cost
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "lab"}
          className={`btn ${tab === "lab" ? "btn-primary" : ""}`}
          onClick={() => setTab("lab")}
        >
          Lab &amp; Compare
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "chunks"}
          className={`btn ${tab === "chunks" ? "btn-primary" : ""}`}
          onClick={() => {
            setTab("chunks");
            void loadChunks();
          }}
        >
          Chunk Inspector
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "status"}
          className={`btn ${tab === "status" ? "btn-primary" : ""}`}
          onClick={() => {
            setTab("status");
            void loadStatus();
          }}
        >
          System Status
        </button>
      </div>

      {tab === "timing" && (
        <div style={{ marginTop: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
            <div className="card" style={{ background: "var(--surface-alt)" }}>
              <div className="muted">Actual Cost</div>
              <strong>${(queryState.done?.actual_cost_usd ?? 0).toFixed(2)}</strong>
            </div>
            <div className="card" style={{ background: "var(--surface-alt)" }}>
              <div className="muted">Shadow Cost</div>
              <strong>${(queryState.done?.shadow_cost_usd ?? 0).toFixed(6)}</strong>
            </div>
            <div className="card" style={{ background: "var(--surface-alt)" }}>
              <div className="muted">LLM Calls (G8)</div>
              <strong>{queryState.done?.llm_calls_used ?? 0}</strong>
            </div>
            <div className="card" style={{ background: "var(--surface-alt)" }}>
              <div className="muted">Tokens (In / Out / Reason)</div>
              <strong>{totalInput} / {totalOutput} / {totalReasoning}</strong>
            </div>
            <div className="card" style={{ background: "var(--surface-alt)" }}>
              <div className="muted">Neurons / TTFT / Total</div>
              <strong>
                {totalNeurons}n / {queryState.done?.ttft_ms ?? "-"}ms / {queryState.done?.total_ms ?? "-"}ms
              </strong>
            </div>
          </div>

          {queryState.stages.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="muted" style={{ marginBottom: 6 }}>Stage Waterfall</div>
              {queryState.stages.map((st) => {
                const maxMs = Math.max(...queryState.stages.map((s) => s.ms ?? 1), 1);
                const pct = Math.max(8, Math.round(((st.ms ?? 10) / maxMs) * 100));
                return (
                  <div key={st.stage} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <span style={{ width: 90, fontSize: "0.85rem" }}>{st.stage}</span>
                    <div style={{ flex: 1, background: "var(--surface-alt)", borderRadius: 6, height: 14 }}>
                      <div style={{ width: `${pct}%`, background: "var(--accent)", height: "100%", borderRadius: 6 }} />
                    </div>
                    <span className="muted" style={{ width: 65, textAlign: "right" }}>{st.ms ?? "..."}ms</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "lab" && (
        <div style={{ marginTop: 12, display: "grid", gap: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
            <label>
              <span className="muted">refuse_below: {(labParams.refuse_below ?? 0.25).toFixed(2)}</span>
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
              <span className="muted">MMR lambda: {(labParams.mmr_lambda ?? 0.7).toFixed(2)}</span>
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
              <span className="muted">Top-k rerank keep: {labParams.rerank_keep ?? 6}</span>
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
              <span className="muted">Rung 3 dense_refuse_below: {(labParams.dense_refuse_below ?? 0.42).toFixed(2)}</span>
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

          <div className="card" style={{ background: "var(--surface-alt)" }}>
            <strong>Compare Presets (Slope Chart)</strong>
            <div className="pill-row" style={{ marginTop: 8 }}>
              <select aria-label="Compare preset A" value={compareA} onChange={(e) => setCompareA(e.target.value as PresetId)} className="field" style={{ width: "auto" }}>
                <option value="fast">Fast</option>
                <option value="balanced">Balanced</option>
                <option value="thorough">Thorough</option>
              </select>
              <span>vs</span>
              <select aria-label="Compare preset B" value={compareB} onChange={(e) => setCompareB(e.target.value as PresetId)} className="field" style={{ width: "auto" }}>
                <option value="balanced">Balanced</option>
                <option value="fast">Fast</option>
                <option value="thorough">Thorough</option>
              </select>
              <button type="button" className="btn btn-primary" onClick={() => void onRunCompare(compareA, compareB)}>
                Run Compare
              </button>
            </div>
            {compareResult && (
              <svg viewBox="0 0 360 120" style={{ width: "100%", maxWidth: 360, marginTop: 10 }} role="img" aria-label="Compare slope chart">
                <line x1="70" y1="20" x2="70" y2="100" stroke="#9ca3af" strokeWidth="1" />
                <line x1="290" y1="20" x2="290" y2="100" stroke="#9ca3af" strokeWidth="1" />
                <line
                  x1="70"
                  y1={95 - Math.round(compareResult.a.topScore * 70)}
                  x2="290"
                  y2={95 - Math.round(compareResult.b.topScore * 70)}
                  stroke="#1d4ed8"
                  strokeWidth="3"
                />
                <text x="65" y="16" textAnchor="end" fontSize="11">{compareResult.a.label}</text>
                <text x="295" y="16" textAnchor="start" fontSize="11">{compareResult.b.label}</text>
                <text x="65" y="112" textAnchor="end" fontSize="11">
                  {compareResult.a.topScore.toFixed(2)} ({compareResult.a.ms}ms, {compareResult.a.calls}c)
                </text>
                <text x="295" y="112" textAnchor="start" fontSize="11">
                  {compareResult.b.topScore.toFixed(2)} ({compareResult.b.ms}ms, {compareResult.b.calls}c)
                </text>
              </svg>
            )}
          </div>
        </div>
      )}

      {tab === "chunks" && (
        <div style={{ marginTop: 12, display: "grid", gap: 10 }}>
          <div className="pill-row">
            <input
              type="text"
              className="field"
              style={{ flex: "1 1 220px" }}
              placeholder="Test retrieval query without LLM..."
              aria-label="Test retrieval query"
              value={testQuery}
              onChange={(e) => setTestQuery(e.target.value)}
            />
            <button type="button" className="btn btn-primary" onClick={() => void runTestRetrieval()}>
              Test Retrieval
            </button>
          </div>

          {testResults.length > 0 && (
            <div className="banner">
              <strong>Top Retrieval Matches:</strong>
              <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                {testResults.map((r) => (
                  <li key={r.chunk_id}>
                    <code>{r.chunk_id}</code> ({r.why}): {r.text.slice(0, 120)}...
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
                  Re-chunk First Doc
                </button>
              </div>

              {chunks.map((c, idx) => (
                <div key={c.chunk_id} className="card" style={{ background: "var(--surface-alt)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <strong>{c.chunk_id} ({c.token_count} tok)</strong>
                    <div className="pill-row">
                      <button
                        type="button"
                        className="btn"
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
                          onClick={() =>
                            void patchChunk({
                              action: "merge",
                              chunk_id: c.chunk_id,
                              next_chunk_id: chunks[idx + 1]!.chunk_id
                            })
                          }
                        >
                          Merge Next
                        </button>
                      )}
                      {c.text.length > 40 && (
                        <button
                          type="button"
                          className="btn"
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
                      <button type="button" className="btn btn-danger" onClick={() => void deleteChunk(c.chunk_id)}>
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
                          Save Chunk
                        </button>
                        <button type="button" className="btn" onClick={() => setEditingId(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p style={{ margin: "6px 0 0", fontSize: "0.88rem" }}>{c.text.slice(0, 260)}{c.text.length > 260 ? "..." : ""}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "status" && (
        <div style={{ marginTop: 12, display: "grid", gap: 10 }}>
          <div className="pill-row">
            <input
              type="password"
              className="field"
              style={{ flex: "1 1 200px" }}
              placeholder="Optional owner CRON_SECRET for pool budgets"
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
                style={{
                  margin: 0,
                  overflowX: "auto",
                  background: "var(--surface-alt)",
                  padding: 10,
                  borderRadius: 8,
                  fontSize: "0.82rem"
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
