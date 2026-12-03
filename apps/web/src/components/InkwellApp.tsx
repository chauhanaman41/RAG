"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  AlertCircle,
  FileText,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  Plus,
  RotateCw,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Unlink,
  UploadCloud,
  X
} from "lucide-react";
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
  clearAllPendingBatches,
  clearPendingBatchesForDoc,
  listPendingBatches,
  queuePendingBatch,
  removePendingBatch,
  saveOriginalFile,
  type PendingBatchRecord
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
  page_count?: number | null;
  char_count?: number;
  workspace_ids: string[];
  status?: "indexing" | "ready" | "partial";
}

interface ProviderConfigStatus {
  llm_standard?: boolean;
  llm_private?: boolean;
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
      // Fallback to direct async call if worker blocked
    }
  }
  return buildIngestBatches(req);
}

export function InkwellApp() {
  const [expertMode, setExpertMode] = useState(false);
  const [mode, setMode] = useState<ModeId>("standard");
  const [preset, setPreset] = useState<PresetId>("balanced");
  const [notices, setNotices] = useState<PrivacyNotices | null>(null);
  const [configuredInfo, setConfiguredInfo] = useState<ProviderConfigStatus | null>(null);
  const [bannerOpen, setBannerOpen] = useState(false);
  const [evictedBanner, setEvictedBanner] = useState(false);
  const hasCheckedEvictionRef = useRef(false);

  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [mobilePane, setMobilePane] = useState<"notebook" | "sources" | "files">("notebook");
  const [inspectorTab, setInspectorTab] = useState<"sources" | "timing" | "lab" | "chunks" | "status">("sources");

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [activeWsId, setActiveWsId] = useState("default");
  const [documents, setDocuments] = useState<DocDto[]>([]);
  const [pinnedDocIds, setPinnedDocIds] = useState<string[]>([]);
  const [showNewWs, setShowNewWs] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [wsInstructions, setWsInstructions] = useState("");
  const [pendingBatches, setPendingBatches] = useState<PendingBatchRecord[]>([]);

  const [dragging, setDragging] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [showAdvancedTpl, setShowAdvancedTpl] = useState(false);
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [selectedTemplate, setSelectedTemplate] = useState<TemplateId | "auto">("auto");
  const [ingestStatus, setIngestStatus] = useState("");
  const [ingestError, setIngestError] = useState("");
  const [ingesting, setIngesting] = useState(false);
  const [optimisticDoc, setOptimisticDoc] = useState<{
    doc_id: string;
    doc_title: string;
    progressLabel: string;
  } | null>(null);

  const [question, setQuestion] = useState("");
  const [chatHistory, setChatHistory] = useState<ChatTurn[]>([]);
  const [labParams, setLabParams] = useState<LabParams>({});
  const [selectedSource, setSelectedSource] = useState<RetrievedSource | null>(null);
  const [pulsedIndex, setPulsedIndex] = useState<number | null>(null);
  const [compareResult, setCompareResult] = useState<{
    a: { label: string; ms: number; calls: number; topScore: number };
    b: { label: string; ms: number; calls: number; topScore: number };
  } | null>(null);

  const [queryState, dispatch] = useReducer(queryReducer, INITIAL_QUERY_STATE);
  const lastQuestionRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const syncPendingState = useCallback(async (serverDocs: DocDto[]) => {
    const rawPending = await listPendingBatches();
    const readyIds = new Set(
      serverDocs.filter((d) => (d.status ?? "ready") === "ready").map((d) => d.doc_id)
    );
    const staleCutoff = Date.now() - 12 * 3600 * 1000;
    const activePending: PendingBatchRecord[] = [];
    for (const rec of rawPending) {
      if (readyIds.has(rec.doc_id) || (rec.created_at && rec.created_at < staleCutoff)) {
        await removePendingBatch(rec.doc_id, rec.batch.batch_index);
      } else {
        activePending.push(rec);
      }
    }
    setPendingBatches(activePending);
  }, []);

  const refreshNotebook = useCallback(async () => {
    const [nbRes, provRes] = await Promise.all([
      fetch("/api/notebook", { cache: "no-store" }),
      fetch("/api/providers", { cache: "no-store" })
    ]);
    let loadedDocs: DocDto[] = [];
    if (nbRes.ok) {
      const nb = (await nbRes.json()) as {
        evicted: boolean;
        workspaces: WorkspaceDto[];
        documents: DocDto[];
      };
      loadedDocs = nb.documents;
      if (!hasCheckedEvictionRef.current) {
        hasCheckedEvictionRef.current = true;
        if (nb.evicted && nb.documents.length === 0) {
          setEvictedBanner(true);
        }
      } else if (nb.documents.length > 0) {
        setEvictedBanner(false);
      }
      setWorkspaces(nb.workspaces);
      setDocuments(nb.documents);
      const cur = nb.workspaces.find((w) => w.id === activeWsId) ?? nb.workspaces[0];
      if (cur) {
        setActiveWsId(cur.id);
        setWsInstructions(cur.instructions);
      }
    }
    await syncPendingState(loadedDocs);

    if (provRes.ok) {
      const prov = (await provRes.json()) as {
        privacy_notices: PrivacyNotices;
        configured?: ProviderConfigStatus;
      };
      setNotices(prov.privacy_notices);
      if (prov.configured) setConfiguredInfo(prov.configured);
      if (typeof window !== "undefined") {
        const ack = window.localStorage.getItem("inkwell_privacy_ack_v1");
        if (!ack) setBannerOpen(true);
      }
    }
  }, [activeWsId, syncPendingState]);

  useEffect(() => {
    void refreshNotebook();
  }, [refreshNotebook]);

  const activeWs = workspaces.find((w) => w.id === activeWsId) ?? workspaces[0];
  const wsDocs = documents.filter((d) => d.workspace_ids.includes(activeWsId));

  const sendBatchesToServer = async (
    batches: WorkerChunkResponse["batches"],
    docTitle: string
  ) => {
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      await queuePendingBatch(batch.doc_id, batch);
      setOptimisticDoc({
        doc_id: batch.doc_id,
        doc_title: docTitle,
        progressLabel: `Batch ${i + 1}/${batches.length}`
      });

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
          const ev = JSON.parse(line) as { type: string; message?: string };
          if (ev.type === "error") batchErr = ev.message ?? "Batch error";
          if (ev.type === "progress") setIngestStatus(ev.message ?? "Embedding...");
        }
      }
      if (batchErr) throw new Error(batchErr);
      await removePendingBatch(batch.doc_id, batch.batch_index);

      if (i === 0) {
        await refreshNotebook();
      }
    }
  };

  const ingestTextOrBlocks = async (
    title: string,
    text: string,
    blocks?: WorkerChunkRequest["blocks"],
    originalFile?: File,
    docStats?: { pageCount?: number | null; charCount?: number }
  ) => {
    if (!text.trim()) return;
    setIngesting(true);
    setIngestError("");
    setEvictedBanner(false);
    setIngestStatus("Chunking in Web Worker...");
    const docId = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const resolvedTitle = title || "Pasted Note";
    setOptimisticDoc({ doc_id: docId, doc_title: resolvedTitle, progressLabel: "Chunking..." });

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
        docTitle: resolvedTitle,
        workspaceId: activeWsId,
        template: selectedTemplate,
        fileName: originalFile?.name,
        text,
        blocks,
        pageCount: docStats?.pageCount ?? null,
        charCount: docStats?.charCount ?? text.length
      });

      if (workerOut.error) throw new Error(workerOut.error);
      await sendBatchesToServer(workerOut.batches, resolvedTitle);
      await clearPendingBatchesForDoc(docId);

      // Update local state immediately to 'ready' before server refresh completes
      setDocuments((prev) =>
        prev.map((d) => (d.doc_id === docId ? { ...d, status: "ready" } : d))
      );
      setIngestStatus(
        workerOut.truncatedFrom
          ? `Indexed ${workerOut.totalChunks} of ${workerOut.truncatedFrom} chunks (1,000-chunk cap; ${TEMPLATES[workerOut.template].label}).`
          : `Indexed ${workerOut.totalChunks} chunks (${TEMPLATES[workerOut.template].label} template).`
      );
      setPasteTitle("");
      setPasteText("");
      setShowPaste(false);
      await refreshNotebook();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Ingest paused; batch kept in IndexedDB.";
      setIngestError(msg);
      setIngestStatus("");
      await refreshNotebook();
    } finally {
      setOptimisticDoc(null);
      setIngesting(false);
    }
  };

  const handleSelectedFile = async (file: File) => {
    setIngesting(true);
    setIngestError("");
    setEvictedBanner(false);
    setIngestStatus(`Parsing ${file.name}...`);
    try {
      const isPdf = file.name.toLowerCase().endsWith(".pdf");
      const parsed = await parseBrowserFile(file);
      if ((isPdf && parsed.rawTextItemCount === 0) || !parsed.text.trim()) {
        setIngestStatus("");
        setIngestError(
          isPdf
            ? "This PDF appears to be scanned images; text-based PDFs only."
            : `No extractable text found in ${file.name}.`
        );
      } else {
        await ingestTextOrBlocks(parsed.title, parsed.text, parsed.blocks, file, {
          pageCount: parsed.pageCount,
          charCount: parsed.charCount
        });
      }
    } catch (err) {
      setIngestStatus("");
      setIngestError(err instanceof Error ? err.message : `Failed to parse ${file.name}`);
    } finally {
      setIngesting(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const retryPendingBatches = async () => {
    const pending = await listPendingBatches();
    if (pending.length === 0) return;
    setIngesting(true);
    setIngestError("");
    try {
      await sendBatchesToServer(
        pending.map((p) => p.batch),
        pending[0]!.batch.doc_title
      );
      setIngestStatus("Retried pending batches successfully.");
      await refreshNotebook();
    } catch (err) {
      setIngestError(err instanceof Error ? err.message : "Retry failed");
      await refreshNotebook();
    } finally {
      setOptimisticDoc(null);
      setIngesting(false);
    }
  };

  const dismissPendingBatches = async () => {
    await clearAllPendingBatches();
    setPendingBatches([]);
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
    setPulsedIndex(null);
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
    setPendingBatches([]);
    setIngestStatus("");
    setIngestError("");
    setEvictedBanner(false);
    setConfirmDeleteOpen(false);
    setSettingsOpen(false);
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
      setShowNewWs(false);
      setActiveWsId(workspace.id);
      await refreshNotebook();
    }
  };

  const handleSelectCitation = (src: RetrievedSource) => {
    setRightOpen(true);
    setInspectorTab("sources");
    setMobilePane("sources");
    setSelectedSource(src);
    setPulsedIndex(src.index);
  };

  const desktopGridCols = `${leftOpen ? "280px" : "0px"} minmax(0, 1fr) ${rightOpen ? "400px" : "0px"}`;
  const activeModeConfigured =
    configuredInfo === null ||
    (mode === "standard" ? configuredInfo.llm_standard !== false : configuredInfo.llm_private !== false);

  return (
    <div className="shell-root">
      {/* Compact 56px Topbar */}
      <header className="topbar">
        <div className="brand-group">
          <button
            type="button"
            className="btn-icon"
            onClick={() => setLeftOpen((v) => !v)}
            aria-label={leftOpen ? "Collapse sources sidebar" : "Expand sources sidebar"}
            title={leftOpen ? "Collapse sidebar" : "Expand sidebar"}
          >
            {leftOpen ? <PanelLeftClose size={17} aria-hidden="true" /> : <PanelLeftOpen size={17} aria-hidden="true" />}
          </button>
          <h1 className="brand-title">Inkwell</h1>
          <span className="cost-badge" title="Actual recurring hosting & inference cost">$0.00</span>
          <button
            type="button"
            className="btn"
            style={{ minHeight: 36, padding: "4px 10px", fontSize: "0.8rem" }}
            onClick={() => setBannerOpen(true)}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            <span>Privacy</span>
          </button>
        </div>

        <div className="pill-row">
          <div className="segmented" role="group" aria-label="Inference mode">
            <button
              type="button"
              className="seg-btn"
              onClick={() => setMode("standard")}
              aria-pressed={mode === "standard"}
              title="Uses Google Gemini Flash with Groq fallback; enables Overview summaries"
            >
              Standard (Gemini)
            </button>
            <button
              type="button"
              className="seg-btn"
              onClick={() => setMode("private")}
              aria-pressed={mode === "private"}
              title="Uses Groq with Zero Data Retention enabled and Cloudflare fallback"
            >
              Private (Groq ZDR)
            </button>
          </div>

          <div className="segmented" role="group" aria-label="Interface complexity">
            <button
              type="button"
              className="seg-btn"
              onClick={() => {
                setExpertMode(false);
                if (inspectorTab !== "sources") setInspectorTab("sources");
              }}
              aria-pressed={!expertMode}
            >
              Simple
            </button>
            <button
              type="button"
              className="seg-btn"
              onClick={() => {
                setExpertMode(true);
                setRightOpen(true);
              }}
              aria-pressed={expertMode}
            >
              Expert
            </button>
          </div>

          <button
            type="button"
            className="btn-icon"
            onClick={() => setSettingsOpen(true)}
            aria-label="Settings and data controls"
            title="Settings & Data"
          >
            <Settings size={17} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="btn-icon"
            onClick={() => setRightOpen((v) => !v)}
            aria-label={rightOpen ? "Collapse inspector drawer" : "Expand inspector drawer"}
            title={rightOpen ? "Collapse inspector" : "Expand inspector"}
          >
            {rightOpen ? <PanelRightClose size={17} aria-hidden="true" /> : <PanelRightOpen size={17} aria-hidden="true" />}
          </button>
        </div>
      </header>

      {/* Mobile Pane Switcher (<1024px) */}
      <nav className="mobile-tabs" aria-label="Mobile workspace views">
        <div className="segmented" style={{ width: "100%", display: "grid", gridTemplateColumns: "1fr 1fr 1fr" }}>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={mobilePane === "notebook"}
            onClick={() => setMobilePane("notebook")}
          >
            Notebook
          </button>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={mobilePane === "sources"}
            onClick={() => setMobilePane("sources")}
          >
            Sources ({queryState.sources.length})
          </button>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={mobilePane === "files"}
            onClick={() => setMobilePane("files")}
          >
            Files ({wsDocs.length})
          </button>
        </div>
      </nav>

      {/* Three-Pane Main Workspace */}
      <main
        id="main-content"
        className="workspace-panes"
        style={{ gridTemplateColumns: desktopGridCols }}
      >
        {/* Left Sidebar: Workspaces, Dropzone & Active Docs */}
        <aside
          aria-label="Workspaces and sources"
          className={`pane-left ${mobilePane !== "files" ? "pane-hidden-mobile" : ""}`}
          style={!leftOpen ? { display: "none" } : undefined}
        >
          {/* Workspaces */}
          <section>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h2 style={{ margin: 0, fontSize: "0.9rem" }}>Workspaces ({workspaces.length}/3)</h2>
              {workspaces.length < 3 && (
                <button
                  type="button"
                  className="btn"
                  style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.78rem" }}
                  onClick={() => setShowNewWs((v) => !v)}
                >
                  <Plus size={14} aria-hidden="true" /> New
                </button>
              )}
            </div>

            <div className="pill-row" style={{ marginBottom: 8 }}>
              {workspaces.map((ws) => (
                <button
                  key={ws.id}
                  type="button"
                  className="btn"
                  style={{
                    minHeight: 36,
                    padding: "4px 10px",
                    fontSize: "0.82rem",
                    borderColor: ws.id === activeWsId ? "var(--accent)" : undefined,
                    background: ws.id === activeWsId ? "var(--accent-soft)" : undefined
                  }}
                  onClick={() => {
                    setActiveWsId(ws.id);
                    setWsInstructions(ws.instructions);
                    setChatHistory([]);
                  }}
                >
                  {ws.name}
                </button>
              ))}
            </div>

            {showNewWs && workspaces.length < 3 && (
              <div className="pill-row" style={{ marginBottom: 8 }}>
                <input
                  type="text"
                  className="field"
                  style={{ flex: 1, minHeight: 38 }}
                  placeholder="Workspace name..."
                  aria-label="New workspace name"
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                />
                <button type="button" className="btn" style={{ minHeight: 38 }} onClick={() => void handleCreateWorkspace()}>
                  Save
                </button>
              </div>
            )}

            {activeWs && (
              <div style={{ display: "grid", gap: 6 }}>
                <div className="segmented" role="group" aria-label="Workspace thread mode" style={{ width: "100%", display: "grid", gridTemplateColumns: "1fr 1fr" }}>
                  <button
                    type="button"
                    className="seg-btn"
                    aria-pressed={activeWs.mode === "ask"}
                    onClick={async () => {
                      await fetch("/api/workspaces", {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ action: "update", workspace_id: activeWs.id, mode: "ask" })
                      });
                      setChatHistory([]);
                      await refreshNotebook();
                    }}
                  >
                    Ask (1-turn)
                  </button>
                  <button
                    type="button"
                    className="seg-btn"
                    aria-pressed={activeWs.mode === "chat"}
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

                <div className="muted" style={{ fontSize: "0.75rem", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                  <span>
                    {activeWs.mode === "chat"
                      ? `4-turn memory active (${Math.floor(chatHistory.length / 2)}/4 turns)`
                      : "Single-turn: questions run independently"}
                  </span>
                  {activeWs.mode === "chat" && chatHistory.length > 0 && (
                    <button
                      type="button"
                      className="btn"
                      style={{ minHeight: 28, padding: "2px 8px", fontSize: "0.72rem" }}
                      onClick={() => setChatHistory([])}
                    >
                      Clear
                    </button>
                  )}
                </div>

                {expertMode && (
                  <div style={{ display: "grid", gap: 6, marginTop: 4 }}>
                    <textarea
                      rows={2}
                      maxLength={500}
                      className="field"
                      placeholder="Workspace system guidance (<=500 chars)..."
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
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Add Sources Dropzone */}
          <section>
            <h2 style={{ margin: "0 0 8px", fontSize: "0.9rem" }}>Add Sources</h2>
            <div
              className="dropzone"
              data-dragging={dragging}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer.files?.[0];
                if (f) void handleSelectedFile(f);
              }}
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadCloud size={22} aria-hidden="true" style={{ color: "var(--accent)" }} />
              <span style={{ fontSize: "0.84rem", fontWeight: 500 }}>
                Drop PDF, DOCX, CSV, MD, or click to browse
              </span>
              <input
                ref={fileInputRef}
                type="file"
                aria-label="Upload File (PDF, DOCX, CSV, HTML, MD, TXT)"
                accept=".pdf,.docx,.csv,.tsv,.html,.htm,.md,.txt"
                disabled={ingesting}
                style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  if (file) void handleSelectedFile(file);
                }}
              />
            </div>

            <div className="pill-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn"
                style={{ flex: 1, fontSize: "0.8rem" }}
                onClick={() => setShowPaste((v) => !v)}
                aria-expanded={showPaste}
              >
                {showPaste ? "Hide paste notes" : "Paste text / notes"}
              </button>
              <button
                type="button"
                className="btn"
                style={{ fontSize: "0.8rem" }}
                onClick={() => setShowAdvancedTpl((v) => !v)}
                aria-expanded={showAdvancedTpl}
                title="Select chunking template"
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                <span>
                  {selectedTemplate === "auto" ? "Auto" : TEMPLATES[selectedTemplate].label}
                </span>
              </button>
            </div>

            {(showAdvancedTpl || expertMode) && (
              <label style={{ display: "block", marginTop: 8 }}>
                <span className="muted" style={{ fontSize: "0.78rem" }}>Chunking Template</span>
                <select
                  className="field"
                  style={{ marginTop: 4 }}
                  value={selectedTemplate}
                  onChange={(e) => setSelectedTemplate(e.target.value as TemplateId | "auto")}
                >
                  <option value="auto">Auto-detect</option>
                  {Object.values(TEMPLATES).map((t) => (
                    <option key={t.id} value={t.id}>{t.label}</option>
                  ))}
                </select>
              </label>
            )}

            {showPaste && (
              <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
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
                  placeholder="Paste text, email thread, contract, notes..."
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
              </div>
            )}

            {ingestStatus && (
              <div className="info-box" role="status" style={{ marginTop: 8, fontSize: "0.82rem" }}>
                {ingestStatus}
              </div>
            )}

            {ingestError && (
              <div className="banner banner-error" role="alert" style={{ marginTop: 8, fontSize: "0.82rem", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 6 }}>
                <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                  <AlertCircle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{ingestError}</span>
                </div>
                <button
                  type="button"
                  className="btn-icon"
                  style={{ minHeight: 28, minWidth: 28 }}
                  onClick={() => setIngestError("")}
                  aria-label="Dismiss upload error"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}

            {pendingBatches.length > 0 && (
              <div className="pill-row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn"
                  style={{ flex: 1, fontSize: "0.8rem" }}
                  onClick={() => void retryPendingBatches()}
                >
                  <RotateCw size={14} aria-hidden="true" />
                  <span>
                    Retry {pendingBatches[0]!.batch.doc_title.slice(0, 18)} ({pendingBatches.length})
                  </span>
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  style={{ minHeight: 38, minWidth: 38 }}
                  onClick={() => void dismissPendingBatches()}
                  aria-label="Dismiss pending batches"
                  title="Discard unsent pending batches"
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            )}
          </section>

          {/* Active Documents List */}
          <section>
            <h2 style={{ margin: "0 0 8px", fontSize: "0.9rem" }}>
              Workspace Docs ({wsDocs.length + (optimisticDoc && !wsDocs.some((d) => d.doc_id === optimisticDoc.doc_id) ? 1 : 0)})
            </h2>

            {optimisticDoc && !wsDocs.some((d) => d.doc_id === optimisticDoc.doc_id) && (
              <div className="card" style={{ padding: 10, marginBottom: 8, background: "var(--accent-soft)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: "0.84rem", fontWeight: 600 }}>{optimisticDoc.doc_title}</span>
                  <span className="badge badge-warn">{optimisticDoc.progressLabel}</span>
                </div>
              </div>
            )}

            {wsDocs.length === 0 && !optimisticDoc ? (
              <p className="muted" style={{ margin: 0 }}>No documents attached to this workspace.</p>
            ) : (
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
                {wsDocs.map((d) => {
                  const pinned = pinnedDocIds.includes(d.doc_id);
                  const isUploadingThis = optimisticDoc?.doc_id === d.doc_id;
                  const statusLabel = isUploadingThis ? optimisticDoc.progressLabel : (d.status ?? "ready");
                  const isReady = !isUploadingThis && statusLabel === "ready";
                  return (
                    <li key={d.doc_id} className="card" style={{ padding: 10 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 6 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <FileText size={14} aria-hidden="true" style={{ flexShrink: 0, color: "var(--ink-muted)" }} />
                          <span
                            title={d.doc_title}
                            style={{ fontWeight: 600, fontSize: "0.84rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          >
                            {d.doc_title}
                          </span>
                        </div>
                        <span className={`badge ${isReady ? "badge-ready" : "badge-warn"}`}>
                          {statusLabel}
                        </span>
                      </div>

                      <div className="muted" style={{ fontSize: "0.76rem", marginTop: 3 }}>
                        {d.chunk_count} chunks{d.page_count ? ` · ${d.page_count}p` : ""} · {d.template}
                      </div>

                      <div className="pill-row" style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn"
                          style={{
                            minHeight: 34,
                            padding: "2px 8px",
                            fontSize: "0.76rem",
                            borderColor: pinned ? "var(--accent)" : undefined,
                            background: pinned ? "var(--accent-soft)" : undefined
                          }}
                          onClick={() =>
                            setPinnedDocIds((prev) =>
                              pinned ? prev.filter((id) => id !== d.doc_id) : [...prev, d.doc_id]
                            )
                          }
                        >
                          <Pin size={12} aria-hidden="true" /> {pinned ? "Pinned" : "Pin"}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.76rem" }}
                          title="Detach from this workspace"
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
                          <Unlink size={12} aria-hidden="true" /> Detach
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.76rem", color: "var(--danger)" }}
                          title="Delete document permanently"
                          onClick={async () => {
                            await clearPendingBatchesForDoc(d.doc_id);
                            await fetch(`/api/notebook?doc_id=${encodeURIComponent(d.doc_id)}`, {
                              method: "DELETE"
                            });
                            await refreshNotebook();
                          }}
                        >
                          <Trash2 size={12} aria-hidden="true" /> Delete
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {documents.some((d) => !d.workspace_ids.includes(activeWsId)) && (
              <div style={{ marginTop: 10 }}>
                <div className="muted" style={{ fontSize: "0.78rem" }}>Attach existing session doc (SHA-256 reuse):</div>
                <div className="pill-row" style={{ marginTop: 4 }}>
                  {documents
                    .filter((d) => !d.workspace_ids.includes(activeWsId))
                    .map((d) => (
                      <button
                        key={d.doc_id}
                        type="button"
                        className="btn"
                        style={{ minHeight: 34, padding: "2px 8px", fontSize: "0.78rem" }}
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
                        <Plus size={12} aria-hidden="true" /> {d.doc_title}
                      </button>
                    ))}
                </div>
              </div>
            )}
          </section>
        </aside>

        {/* Center Canvas: Composer + Collapsible Progress + Answer */}
        <section
          aria-label="Ask a question and view answer"
          className={`pane-center ${mobilePane !== "notebook" ? "pane-hidden-mobile" : ""}`}
        >
          {evictedBanner && (
            <div className="banner banner-warn" role="status" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span>Your previous notebook expired after 7 days of inactivity and was cleared.</span>
              <button
                type="button"
                className="btn-icon"
                style={{ minHeight: 28, minWidth: 28 }}
                onClick={() => setEvictedBanner(false)}
                aria-label="Dismiss expiration notice"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}

          {!activeModeConfigured && (
            <div className="banner banner-warn" role="status">
              <strong>LLM API keys not set on server:</strong> Add <code>GEMINI_API_KEY</code> or <code>GROQ_API_KEY</code> in deployment Environment Variables to enable generated answers. Until then, queries return ranked source passages.
            </div>
          )}

          <div className="composer-card">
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
                  style={{ flex: "1 1 220px" }}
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

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <div className="segmented" role="group" aria-label="Retrieval preset">
                  {(["fast", "balanced", "thorough", "overview"] as PresetId[]).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="seg-btn"
                      onClick={() => setPreset(p)}
                      aria-pressed={preset === p}
                    >
                      {p.charAt(0).toUpperCase() + p.slice(1)}
                    </button>
                  ))}
                </div>

                <span className="muted" style={{ fontSize: "0.78rem" }}>
                  {mode === "private"
                    ? "Private: Groq ZDR (no Gemini/Jina/Cohere)"
                    : "Standard: Gemini Flash + hybrid rerank"}
                  {" · "}
                  {activeWs?.mode === "chat" ? "Chat (4-turn)" : "Ask (1-turn)"}
                </span>
              </div>
            </form>

            <StageDoodles
              stages={queryState.stages}
              running={queryState.running}
              totalMs={queryState.done?.total_ms}
              sourceCount={queryState.sources.length}
            />
          </div>

          <AnswerView
            state={queryState}
            onFollowUp={(fu) => {
              setQuestion(fu);
              void streamQuery(fu);
            }}
            onRetry={() => {
              if (lastQuestionRef.current) void streamQuery(lastQuestionRef.current);
            }}
            onSelectCitation={handleSelectCitation}
          />
        </section>

        {/* Right Inspector Drawer: Sources + Expert Tabs */}
        <aside
          aria-label="Source and inspection drawer"
          className={`pane-right ${mobilePane !== "sources" ? "pane-hidden-mobile" : ""}`}
          style={!rightOpen ? { display: "none" } : undefined}
        >
          {expertMode && (
            <div className="segmented" role="tablist" aria-label="Inspector tabs" style={{ flexWrap: "wrap" }}>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "sources"}
                className="seg-btn"
                onClick={() => setInspectorTab("sources")}
              >
                Sources ({queryState.sources.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "timing"}
                className="seg-btn"
                onClick={() => setInspectorTab("timing")}
              >
                Timing
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "lab"}
                className="seg-btn"
                onClick={() => setInspectorTab("lab")}
              >
                Lab
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "chunks"}
                className="seg-btn"
                onClick={() => setInspectorTab("chunks")}
              >
                Chunks
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorTab === "status"}
                className="seg-btn"
                onClick={() => setInspectorTab("status")}
              >
                Status
              </button>
            </div>
          )}

          {(!expertMode || inspectorTab === "sources") ? (
            <SourcesPanel
              sources={queryState.sources}
              unreranked={queryState.unreranked}
              selectedSource={selectedSource}
              pulsedIndex={pulsedIndex}
              onSelectSource={(s) => setSelectedSource(s)}
            />
          ) : (
            <ExpertTools
              workspaceId={activeWsId}
              queryState={queryState}
              labParams={labParams}
              onChangeLab={setLabParams}
              compareResult={compareResult}
              activeTab={inspectorTab}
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
        </aside>
      </main>

      {/* CI-Gated Privacy Modal */}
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

      {/* Settings & Data Management Modal (HCI Error Prevention for Delete my data) */}
      {settingsOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-modal-title"
        >
          <div className="modal-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h2 id="settings-modal-title" style={{ margin: 0, fontSize: "1.05rem" }}>
                Settings &amp; Data Controls
              </h2>
              <button type="button" className="btn" onClick={() => { setSettingsOpen(false); setConfirmDeleteOpen(false); }}>
                Close
              </button>
            </div>

            <div style={{ marginTop: 12, display: "grid", gap: 12 }}>
              <div className="info-box">
                Notebooks expire automatically 7 days after last activity. Use <strong>Delete my data</strong> to immediately clear all Qdrant vectors, Redis session metadata, and local IndexedDB files.
              </div>

              {!confirmDeleteOpen ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => setConfirmDeleteOpen(true)}
                >
                  Delete my data
                </button>
              ) : (
                <div className="banner banner-error">
                  <strong>Confirm permanent deletion?</strong>
                  <p style={{ margin: "6px 0 10px" }}>
                    This will erase all workspaces, documents, and cached queries for this session immediately.
                  </p>
                  <div className="pill-row">
                    <button type="button" className="btn btn-danger" onClick={() => void handleDeleteAll()}>
                      Yes, erase everything
                    </button>
                    <button type="button" className="btn" onClick={() => setConfirmDeleteOpen(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
