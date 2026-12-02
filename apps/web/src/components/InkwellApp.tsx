"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  TEMPLATES,
  type ChatTurn,
  type LabParams,
  type ModeId,
  type PresetId,
  type PrivacyNotices,
  type RetrievedSource,
  type SSEEvent,
  type TemplateId
} from "@inkwell/core";
import { parseBrowserFile } from "@/lib/file-parser";
import {
  clearAllLocalData,
  listPendingBatches,
  queuePendingBatch,
  removePendingBatch,
  saveOriginalFile
} from "@/lib/idb";
import { INITIAL_QUERY_STATE, queryReducer } from "@/lib/sse-reducer";
import {
  buildIngestBatches,
  type WorkerChunkRequest,
  type WorkerChunkResponse
} from "@/lib/chunk-batches";
import { AnswerView } from "./AnswerView";
import { ExpertTools } from "./ExpertTools";
import { PrivacyBanner } from "./PrivacyBanner";
import { SourcesPanel } from "./SourcesPanel";
import { StageDoodles } from "./StageDoodles";

interface WorkspaceDto {
  id: string;
  name: string;
  mode: "ask" | "chat";
  instructions: string;
  doc_ids: string[];
}

interface DocDto {
  doc_id: string;
  doc_title: string;
  doc_hash: string;
  template: TemplateId;
  chunk_count: number;
  total_tokens: number;
  workspace_ids: string[];
}

async function runChunkWorker(req: WorkerChunkRequest): Promise<WorkerChunkResponse> {
  if (typeof Worker !== "undefined") {
    try {
      return await new Promise<WorkerChunkResponse>((resolve, reject) => {
        const w = new Worker(new URL("../workers/ingest.worker.ts", import.meta.url));
        const timer = setTimeout(() => {
          w.terminate();
          reject(new Error("Worker timeout"));
        }, 4_000);
        w.onmessage = (ev: MessageEvent<WorkerChunkResponse>) => {
          clearTimeout(timer);
          w.terminate();
          resolve(ev.data);
        };
        w.onerror = () => {
          clearTimeout(timer);
          w.terminate();
          reject(new Error("Worker error"));
        };
        w.postMessage(req);
      });
    } catch {
      // Fallback to direct async call if worker script blocked
    }
  }
  return buildIngestBatches(req);
}

export function InkwellApp() {
  const [expertMode, setExpertMode] = useState(false);
  const [mode, setMode] = useState<ModeId>("standard");
  const [preset, setPreset] = useState<PresetId>("balanced");
  const [notices, setNotices] = useState<PrivacyNotices | null>(null);
  const [bannerOpen, setBannerOpen] = useState(false);
  const [evictedBanner, setEvictedBanner] = useState(false);

  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [activeWsId, setActiveWsId] = useState("default");
  const [documents, setDocuments] = useState<DocDto[]>([]);
  const [pinnedDocIds, setPinnedDocIds] = useState<string[]>([]);
  const [newWsName, setNewWsName] = useState("");
  const [wsInstructions, setWsInstructions] = useState("");
  const [pendingCount, setPendingCount] = useState(0);

  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [selectedTemplate, setSelectedTemplate] = useState<TemplateId | "auto">("auto");
  const [ingestStatus, setIngestStatus] = useState("");
  const [ingesting, setIngesting] = useState(false);

  const [question, setQuestion] = useState("");
  const [chatHistory, setChatHistory] = useState<ChatTurn[]>([]);
  const [labParams, setLabParams] = useState<LabParams>({});
  const [selectedSource, setSelectedSource] = useState<RetrievedSource | null>(null);
  const [compareResult, setCompareResult] = useState<{
    a: { label: string; ms: number; calls: number; topScore: number };
    b: { label: string; ms: number; calls: number; topScore: number };
  } | null>(null);

  const [queryState, dispatch] = useReducer(queryReducer, INITIAL_QUERY_STATE);
  const lastQuestionRef = useRef("");

  const refreshNotebook = useCallback(async () => {
    const [nbRes, provRes, pending] = await Promise.all([
      fetch("/api/notebook"),
      fetch("/api/providers"),
      listPendingBatches()
    ]);
    setPendingCount(pending.length);
    if (nbRes.ok) {
      const nb = (await nbRes.json()) as {
        evicted: boolean;
        workspaces: WorkspaceDto[];
        documents: DocDto[];
      };
      setEvictedBanner(nb.evicted);
      setWorkspaces(nb.workspaces);
      setDocuments(nb.documents);
      const cur = nb.workspaces.find((w) => w.id === activeWsId) ?? nb.workspaces[0];
      if (cur) {
        setActiveWsId(cur.id);
        setWsInstructions(cur.instructions);
      }
    }
    if (provRes.ok) {
      const prov = (await provRes.json()) as { privacy_notices: PrivacyNotices };
      setNotices(prov.privacy_notices);
      if (typeof window !== "undefined") {
        const ack = window.localStorage.getItem("inkwell_privacy_ack_v1");
        if (!ack) setBannerOpen(true);
      }
    }
  }, [activeWsId]);

  useEffect(() => {
    void refreshNotebook();
  }, [refreshNotebook]);

  const activeWs = workspaces.find((w) => w.id === activeWsId) ?? workspaces[0];
  const wsDocs = documents.filter((d) => d.workspace_ids.includes(activeWsId));

  const sendBatchesToServer = async (batches: WorkerChunkResponse["batches"]) => {
    for (const batch of batches) {
      await queuePendingBatch(batch.doc_id, batch);
      const res = await fetch("/api/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch)
      });
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err.error ?? "Ingest failed");
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let batchErr: string | null = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as { type: string; message?: string; chunks_stored?: number };
          if (ev.type === "error") batchErr = ev.message ?? "Batch error";
          if (ev.type === "progress") setIngestStatus(ev.message ?? "Embedding...");
        }
      }
      if (batchErr) throw new Error(batchErr);
      await removePendingBatch(batch.doc_id, batch.batch_index);
    }
  };

  const ingestTextOrBlocks = async (
    title: string,
    text: string,
    blocks?: WorkerChunkRequest["blocks"],
    originalFile?: File
  ) => {
    if (!text.trim()) return;
    setIngesting(true);
    setIngestStatus("Chunking in Web Worker...");
    const docId = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    try {
      if (originalFile) {
        await saveOriginalFile({
          doc_id: docId,
          name: originalFile.name,
          mime: originalFile.type,
          bytes: await originalFile.arrayBuffer(),
          saved_at: new Date().toISOString()
        });
      }

      const workerOut = await runChunkWorker({
        id: docId,
        docId,
        docTitle: title || "Pasted Note",
        workspaceId: activeWsId,
        template: selectedTemplate,
        fileName: originalFile?.name,
        text,
        blocks
      });

      if (workerOut.error) throw new Error(workerOut.error);
      await sendBatchesToServer(workerOut.batches);
      setIngestStatus(
        workerOut.truncatedFrom
          ? `Indexed ${workerOut.totalChunks} of ${workerOut.truncatedFrom} chunks (session cap 1,000; ${TEMPLATES[workerOut.template].label} template).`
          : `Indexed ${workerOut.totalChunks} chunks (${TEMPLATES[workerOut.template].label} template).`
      );
      setPasteTitle("");
      setPasteText("");
      await refreshNotebook();
    } catch (err) {
      setIngestStatus(err instanceof Error ? err.message : "Ingest paused; batch kept in IndexedDB.");
    } finally {
      setIngesting(false);
      setPendingCount((await listPendingBatches()).length);
    }
  };

  const retryPendingBatches = async () => {
    const pending = await listPendingBatches();
    if (pending.length === 0) return;
    setIngesting(true);
    try {
      await sendBatchesToServer(pending.map((p) => p.batch));
      setIngestStatus("Retried pending batches successfully.");
      await refreshNotebook();
    } catch (err) {
      setIngestStatus(err instanceof Error ? err.message : "Retry failed");
    } finally {
      setIngesting(false);
      setPendingCount((await listPendingBatches()).length);
    }
  };

  const runEnrichSummaries = async () => {
    let cursor: number | null = 0;
    while (cursor !== null) {
      const res = await fetch("/api/enrich", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspace: activeWsId,
          kind: "summary",
          mode,
          cursor,
          batch_size: 5
        })
      });
      if (!res.ok || !res.body) break;
      const text = await res.text();
      let next: number | null = null;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line) as { type: string; next_cursor?: number | null };
        if (ev.type === "done") next = ev.next_cursor ?? null;
      }
      cursor = next;
    }
  };

  const streamQuery = async (
    qText: string,
    overridePreset?: PresetId
  ): Promise<{ ms: number; calls: number; topScore: number }> => {
    const trimmed = qText.trim();
    if (!trimmed) return { ms: 0, calls: 0, topScore: 0 };
    lastQuestionRef.current = trimmed;
    setSelectedSource(null);
    dispatch({ type: "reset" });

    const activePreset = overridePreset ?? preset;
    if (activePreset === "overview" && mode === "standard") {
      await runEnrichSummaries();
    }

    const res = await fetch("/api/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        q: trimmed,
        workspace: activeWsId,
        thread: activeWs?.mode ?? "ask",
        history: activeWs?.mode === "chat" ? chatHistory.slice(-8) : [],
        preset: activePreset,
        pinned_doc_ids: pinnedDocIds,
        params: labParams,
        mode
      })
    });

    if (!res.ok || !res.body) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      dispatch({
        type: "sse",
        event: {
          type: "error",
          code: "HTTP_ERROR",
          message: err.error ?? "Request failed",
          retryable: true
        }
      });
      return { ms: 0, calls: 0, topScore: 0 };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullAnswer = "";
    let doneCalls = 0;
    let doneMs = 0;
    let topScore = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const line = frame.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const ev = JSON.parse(line.slice(5).trim()) as SSEEvent;
        if (ev.type === "answer.delta") fullAnswer += ev.delta;
        if (ev.type === "sources" && ev.sources[0]) topScore = ev.sources[0].score;
        if (ev.type === "done") {
          doneCalls = ev.llm_calls_used;
          doneMs = ev.total_ms;
        }
        dispatch({ type: "sse", event: ev });
      }
    }

    dispatch({ type: "finish" });
    if (activeWs?.mode === "chat" && fullAnswer) {
      setChatHistory((prev) => [
        ...prev.slice(-6),
        { role: "user", content: trimmed },
        { role: "assistant", content: fullAnswer.slice(0, 800) }
      ]);
    }
    return { ms: doneMs, calls: doneCalls, topScore };
  };

  const handleDeleteAll = async () => {
    await fetch("/api/notebook", { method: "DELETE" });
    await clearAllLocalData();
    setChatHistory([]);
    setPinnedDocIds([]);
    dispatch({ type: "reset" });
    dispatch({ type: "finish" });
    await refreshNotebook();
  };

  const handleCreateWorkspace = async () => {
    if (!newWsName.trim()) return;
    const res = await fetch("/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newWsName.trim(), mode: "ask" })
    });
    if (res.ok) {
      const { workspace } = (await res.json()) as { workspace: WorkspaceDto };
      setNewWsName("");
      setActiveWsId(workspace.id);
      await refreshNotebook();
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>Inkwell</h1>
          <span className="muted">Free Research &amp; Daily RAG Notebook ($0.00)</span>
        </div>

        <div className="pill-row">
          <button
            type="button"
            className={`btn ${mode === "standard" ? "btn-primary" : ""}`}
            onClick={() => setMode("standard")}
            aria-pressed={mode === "standard"}
          >
            Standard (Gemini)
          </button>
          <button
            type="button"
            className={`btn ${mode === "private" ? "btn-primary" : ""}`}
            onClick={() => setMode("private")}
            aria-pressed={mode === "private"}
          >
            Private (Groq ZDR)
          </button>
          <button
            type="button"
            className={`btn ${expertMode ? "btn-primary" : ""}`}
            onClick={() => setExpertMode((v) => !v)}
            aria-pressed={expertMode}
          >
            {expertMode ? "Expert View" : "Simple View"}
          </button>
          <button type="button" className="btn btn-danger" onClick={() => void handleDeleteAll()}>
            Delete my data
          </button>
        </div>
      </header>

      <PrivacyBanner
        notices={notices}
        mode={mode}
        open={bannerOpen}
        onDismiss={() => {
          setBannerOpen(false);
          if (typeof window !== "undefined") {
            window.localStorage.setItem("inkwell_privacy_ack_v1", "1");
          }
        }}
      />

      {evictedBanner && (
        <div className="banner banner-warn" role="status">
          Your previous notebook expired after 7 days of inactivity and was cleared.
        </div>
      )}

      <main id="main-content" className="main-grid">
        <aside aria-label="Sources and workspaces" style={{ display: "grid", gap: 14 }}>
          <section className="card">
            <h2 style={{ margin: "0 0 8px", fontSize: "1.02rem" }}>Workspaces ({workspaces.length}/3)</h2>
            <div className="pill-row" style={{ marginBottom: 8 }}>
              {workspaces.map((ws) => (
                <button
                  key={ws.id}
                  type="button"
                  className={`btn ${ws.id === activeWsId ? "btn-primary" : ""}`}
                  onClick={() => {
                    setActiveWsId(ws.id);
                    setWsInstructions(ws.instructions);
                    setChatHistory([]);
                  }}
                >
                  {ws.name} ({ws.mode})
                </button>
              ))}
            </div>

            {workspaces.length < 3 && (
              <div className="pill-row" style={{ marginBottom: 8 }}>
                <input
                  type="text"
                  className="field"
                  style={{ flex: 1 }}
                  placeholder="New workspace name..."
                  aria-label="New workspace name"
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                />
                <button type="button" className="btn" onClick={() => void handleCreateWorkspace()}>
                  Add
                </button>
              </div>
            )}

            {activeWs && (
              <div style={{ display: "grid", gap: 8 }}>
                <div className="pill-row">
                  <button
                    type="button"
                    className={`btn ${activeWs.mode === "ask" ? "btn-primary" : ""}`}
                    onClick={async () => {
                      await fetch("/api/workspaces", {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ action: "update", workspace_id: activeWs.id, mode: "ask" })
                      });
                      await refreshNotebook();
                    }}
                  >
                    Ask (1-turn)
                  </button>
                  <button
                    type="button"
                    className={`btn ${activeWs.mode === "chat" ? "btn-primary" : ""}`}
                    onClick={async () => {
                      await fetch("/api/workspaces", {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ action: "update", workspace_id: activeWs.id, mode: "chat" })
                      });
                      await refreshNotebook();
                    }}
                  >
                    Chat (4-turn)
                  </button>
                </div>

                {expertMode && (
                  <>
                    <textarea
                      rows={2}
                      maxLength={500}
                      className="field"
                      placeholder="Workspace instructions (<=500 chars)..."
                      aria-label="Workspace instructions"
                      value={wsInstructions}
                      onChange={(e) => setWsInstructions(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        await fetch("/api/workspaces", {
                          method: "PATCH",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            action: "update",
                            workspace_id: activeWs.id,
                            instructions: wsInstructions
                          })
                        });
                        await refreshNotebook();
                      }}
                    >
                      Save Instructions
                    </button>
                  </>
                )}
              </div>
            )}
          </section>

          <section className="card">
            <h2 style={{ margin: "0 0 8px", fontSize: "1.02rem" }}>Add Content</h2>
            <div style={{ display: "grid", gap: 8 }}>
              <label>
                <span className="muted">Chunking Template</span>
                <select
                  className="field"
                  value={selectedTemplate}
                  onChange={(e) => setSelectedTemplate(e.target.value as TemplateId | "auto")}
                >
                  <option value="auto">Auto-detect</option>
                  {Object.values(TEMPLATES).map((t) => (
                    <option key={t.id} value={t.id}>{t.label}</option>
                  ))}
                </select>
              </label>

              <label>
                <span className="muted">Upload File (PDF, DOCX, CSV, HTML, MD, TXT)</span>
                <input
                  type="file"
                  accept=".pdf,.docx,.csv,.tsv,.html,.htm,.md,.txt"
                  className="field"
                  disabled={ingesting}
                  onChange={async (e) => {
                    const inputEl = e.currentTarget;
                    const file = inputEl.files?.[0];
                    if (!file) return;
                    setIngesting(true);
                    setIngestStatus(`Parsing ${file.name}...`);
                    try {
                      const parsed = await parseBrowserFile(file);
                      if (!parsed.text.trim()) {
                        setIngestStatus(`No extractable text found in ${file.name} (scanned PDFs require offline OCR).`);
                      } else {
                        await ingestTextOrBlocks(parsed.title, parsed.text, parsed.blocks, file);
                      }
                    } catch (err) {
                      setIngestStatus(err instanceof Error ? err.message : `Failed to parse ${file.name}`);
                    } finally {
                      setIngesting(false);
                      inputEl.value = "";
                    }
                  }}
                />
              </label>

              <input
                type="text"
                className="field"
                placeholder="Note title..."
                aria-label="Note title"
                value={pasteTitle}
                onChange={(e) => setPasteTitle(e.target.value)}
              />
              <textarea
                rows={4}
                className="field"
                placeholder="Or paste text, email thread, contract, notes..."
                aria-label="Paste text to index"
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={ingesting || !pasteText.trim()}
                onClick={() => void ingestTextOrBlocks(pasteTitle || "Pasted Note", pasteText)}
              >
                {ingesting ? "Indexing..." : "Index Pasted Text"}
              </button>

              {ingestStatus && <div className="muted" role="status">{ingestStatus}</div>}

              {pendingCount > 0 && (
                <button type="button" className="btn" onClick={() => void retryPendingBatches()}>
                  Retry {pendingCount} Pending Batch(es)
                </button>
              )}
            </div>
          </section>

          <section className="card">
            <h2 style={{ margin: "0 0 8px", fontSize: "1.02rem" }}>
              Workspace Docs ({wsDocs.length})
            </h2>
            {wsDocs.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>No documents attached to this workspace.</p>
            ) : (
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
                {wsDocs.map((d) => {
                  const pinned = pinnedDocIds.includes(d.doc_id);
                  return (
                    <li key={d.doc_id} className="card" style={{ background: "var(--surface-alt)" }}>
                      <div style={{ fontWeight: 600 }}>{d.doc_title}</div>
                      <div className="muted">
                        {d.chunk_count} chunks · {d.template}
                      </div>
                      <div className="pill-row" style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className={`btn ${pinned ? "btn-primary" : ""}`}
                          onClick={() =>
                            setPinnedDocIds((prev) =>
                              pinned ? prev.filter((id) => id !== d.doc_id) : [...prev, d.doc_id]
                            )
                          }
                        >
                          {pinned ? "Pinned" : "Pin"}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={async () => {
                            await fetch("/api/workspaces", {
                              method: "PATCH",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                action: "detach",
                                workspace_id: activeWsId,
                                doc_id: d.doc_id
                              })
                            });
                            await refreshNotebook();
                          }}
                        >
                          Detach
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={async () => {
                            await fetch(`/api/notebook?doc_id=${encodeURIComponent(d.doc_id)}`, {
                              method: "DELETE"
                            });
                            await refreshNotebook();
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {documents.some((d) => !d.workspace_ids.includes(activeWsId)) && (
              <div style={{ marginTop: 10 }}>
                <div className="muted">Attach other session doc (SHA-256 reuse):</div>
                <div className="pill-row" style={{ marginTop: 4 }}>
                  {documents
                    .filter((d) => !d.workspace_ids.includes(activeWsId))
                    .map((d) => (
                      <button
                        key={d.doc_id}
                        type="button"
                        className="btn"
                        onClick={async () => {
                          await fetch("/api/workspaces", {
                            method: "PATCH",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                              action: "attach",
                              workspace_id: activeWsId,
                              doc_hash: d.doc_hash
                            })
                          });
                          await refreshNotebook();
                        }}
                      >
                        + {d.doc_title}
                      </button>
                    ))}
                </div>
              </div>
            )}
          </section>
        </aside>

        <div>
          <section className="card" style={{ marginBottom: 14 }} aria-label="Ask a question">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void streamQuery(question);
              }}
              style={{ display: "grid", gap: 10 }}
            >
              <label htmlFor="query-input" className="sr-only">
                Question
              </label>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input
                  id="query-input"
                  type="text"
                  maxLength={1000}
                  className="field"
                  style={{ flex: "1 1 240px" }}
                  placeholder="Ask a question across your workspace sources..."
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={queryState.running || !question.trim()}
                >
                  {queryState.running ? "Thinking..." : "Ask"}
                </button>
              </div>

              <div className="pill-row">
                {(["fast", "balanced", "thorough", "overview"] as PresetId[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`btn ${preset === p ? "btn-primary" : ""}`}
                    onClick={() => setPreset(p)}
                    aria-pressed={preset === p}
                  >
                    {p.charAt(0).toUpperCase() + p.slice(1)}
                  </button>
                ))}
              </div>
            </form>

            <StageDoodles stages={queryState.stages} running={queryState.running} />
          </section>

          <AnswerView
            state={queryState}
            onFollowUp={(fu) => {
              setQuestion(fu);
              void streamQuery(fu);
            }}
            onRetry={() => {
              if (lastQuestionRef.current) void streamQuery(lastQuestionRef.current);
            }}
            onInspectSource={(s) => setSelectedSource(s)}
          />

          <SourcesPanel
            sources={queryState.sources}
            unreranked={queryState.unreranked}
            selectedSource={selectedSource}
            onSelectSource={(s) => setSelectedSource(s)}
          />

          {expertMode && (
            <ExpertTools
              workspaceId={activeWsId}
              queryState={queryState}
              labParams={labParams}
              onChangeLab={setLabParams}
              compareResult={compareResult}
              onRunCompare={async (a, b) => {
                const qText = question.trim() || lastQuestionRef.current;
                if (!qText) return;
                const resA = await streamQuery(qText, a);
                const resB = await streamQuery(qText, b);
                setCompareResult({
                  a: { label: a, ...resA },
                  b: { label: b, ...resB }
                });
              }}
              onChunksChanged={refreshNotebook}
            />
          )}
        </div>
      </main>

      <footer style={{ marginTop: 28, borderTop: "1px solid var(--border)", paddingTop: 12, display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <span className="muted">
          Inkwell · Non-commercial research &amp; daily use · $0 recurring cost
        </span>
        <button type="button" className="btn" onClick={() => setBannerOpen(true)}>
          Privacy &amp; Terms Notice
        </button>
      </footer>
    </div>
  );
}
