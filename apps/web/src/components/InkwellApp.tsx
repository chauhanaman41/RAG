"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  AlertCircle,
  FileText,
  Info,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  Plus,
  Settings,
  ShieldCheck,
  Trash2,
  Unlink,
  UploadCloud,
  X
} from "lucide-react";
import {
  MAX_WORKSPACE_CHARS,
  sha256Hex,
  type PrivacyNotices,
  type RetrievedSource,
  type SSEEvent
} from "@inkwell/core";
import { parseBrowserFile } from "@/lib/file-parser";
import { clearAllLocalData, saveOriginalFile } from "@/lib/idb";
import { INITIAL_QUERY_STATE, queryReducer } from "@/lib/sse-reducer";
import { AnswerView } from "./AnswerView";
import { PrivacyBanner } from "./PrivacyBanner";
import { SourcesPanel } from "./SourcesPanel";
import { StageDoodles } from "./StageDoodles";

interface WorkspaceDto {
  id: string;
  name: string;
  doc_ids: string[];
}

interface WorkspaceStatsDto {
  doc_count: number;
  char_count: number;
}

interface DocDto {
  id?: string;
  doc_id: string;
  title?: string;
  doc_title: string;
  doc_hash: string;
  page_count?: number | null;
  char_count?: number;
  workspace_ids: string[];
  status?: "ready";
}

interface ProviderConfigStatus {
  redis?: boolean;
  storage?: boolean;
  session_secret?: boolean;
  gemini?: boolean;
  groq?: boolean;
  has_llm?: boolean;
}

export function InkwellApp() {
  const [notices, setNotices] = useState<PrivacyNotices | null>(null);
  const [configuredInfo, setConfiguredInfo] = useState<ProviderConfigStatus | null>(null);
  const [bannerOpen, setBannerOpen] = useState(false);
  const [evictedBanner, setEvictedBanner] = useState(false);
  const hasCheckedEvictionRef = useRef(false);

  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [mobilePane, setMobilePane] = useState<"notebook" | "sources" | "files">("notebook");

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [workspaceStats, setWorkspaceStats] = useState<Record<string, WorkspaceStatsDto>>({});
  const [activeWsId, setActiveWsId] = useState("default");
  const [documents, setDocuments] = useState<DocDto[]>([]);
  const [pinnedDocIds, setPinnedDocIds] = useState<string[]>([]);
  const [showNewWs, setShowNewWs] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [maxWorkspaceChars, setMaxWorkspaceChars] = useState(MAX_WORKSPACE_CHARS);
  const [notebookError, setNotebookError] = useState("");

  const [dragging, setDragging] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [ingestStatus, setIngestStatus] = useState("");
  const [dedupNotice, setDedupNotice] = useState("");
  const [ingestError, setIngestError] = useState("");
  const [ingesting, setIngesting] = useState(false);

  const [question, setQuestion] = useState("");
  const [selectedSource, setSelectedSource] = useState<RetrievedSource | null>(null);
  const [pulsedIndex, setPulsedIndex] = useState<number | null>(null);

  const [queryState, dispatch] = useReducer(queryReducer, INITIAL_QUERY_STATE);
  const lastQuestionRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const refreshNotebook = useCallback(async () => {
    try {
      const [nbRes, provRes] = await Promise.all([
        fetch("/api/notebook", { cache: "no-store" }),
        fetch("/api/providers", { cache: "no-store" })
      ]);

      if (nbRes.ok) {
        const nb = (await nbRes.json()) as {
          evicted?: boolean;
          workspaces?: WorkspaceDto[];
          documents?: DocDto[];
          workspace_stats?: Record<string, WorkspaceStatsDto>;
          max_workspace_chars?: number;
        };
        if (Array.isArray(nb.documents) && Array.isArray(nb.workspaces)) {
          setNotebookError("");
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
          if (nb.workspace_stats) setWorkspaceStats(nb.workspace_stats);
          if (typeof nb.max_workspace_chars === "number") {
            setMaxWorkspaceChars(nb.max_workspace_chars);
          }
          const cur = nb.workspaces.find((w) => w.id === activeWsId) ?? nb.workspaces[0];
          if (cur) setActiveWsId(cur.id);
        }
      } else {
        const errBody = (await nbRes.json().catch(() => null)) as { error?: string } | null;
        setNotebookError(
          errBody?.error || `Failed to sync workspace from server (HTTP ${nbRes.status}).`
        );
      }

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
    } catch {
      setNotebookError("Network error loading workspace; keeping current state.");
    }
  }, [activeWsId]);

  useEffect(() => {
    void refreshNotebook();
  }, [refreshNotebook]);

  const wsDocs = documents.filter((d) => d.workspace_ids.includes(activeWsId));
  const serverWsStats = workspaceStats[activeWsId];
  const wsDocCount = serverWsStats ? serverWsStats.doc_count : wsDocs.length;
  const wsCharsUsed = serverWsStats
    ? serverWsStats.char_count
    : wsDocs.reduce((sum, d) => sum + (d.char_count ?? 0), 0);
  const meterPct = Math.min(100, Math.round((wsCharsUsed / Math.max(1, maxWorkspaceChars)) * 100));

  const ingestUnifiedDocument = async (params: {
    title: string;
    text: string;
    pagesMap?: Record<string, string>;
    pageCount?: number | null;
    sourceType: "pdf" | "docx" | "txt" | "md" | "paste";
    originalFile?: File;
  }) => {
    if (!params.text.trim()) return;
    setIngesting(true);
    setIngestError("");
    setDedupNotice("");
    setEvictedBanner(false);

    try {
      const contentHash = await sha256Hex(params.text);
      const alreadyInWs = wsDocs.some((d) => d.doc_hash === contentHash);
      if (!alreadyInWs && wsCharsUsed + params.text.length > maxWorkspaceChars) {
        throw new Error(
          `Workspace full: adding "${params.title}" (${params.text.length.toLocaleString()} chars) reaches ${(wsCharsUsed + params.text.length).toLocaleString()} / ${maxWorkspaceChars.toLocaleString()} chars. Delete an existing document first.`
        );
      }

      const hasPages = Boolean(params.pagesMap && Object.keys(params.pagesMap).length > 0);
      const bodyPayload = hasPages
        ? {
            title: params.title || "Pasted Note",
            workspace_id: activeWsId,
            page_count: params.pageCount ?? null,
            pages: params.pagesMap,
            source_type: params.sourceType
          }
        : {
            title: params.title || "Pasted Note",
            workspace_id: activeWsId,
            text: params.text,
            page_count: params.pageCount ?? null,
            source_type: params.sourceType
          };
      const serialized = JSON.stringify(bodyPayload);
      const payloadBytes = new TextEncoder().encode(serialized).length;
      if (payloadBytes > 4_000_000) {
        throw new Error(
          `File too large: extracted payload (${(payloadBytes / 1_000_000).toFixed(2)} MB) exceeds the 4 MB upload limit.`
        );
      }

      setIngestStatus(`Saving "${params.title}" to workspace...`);

      const res = await fetch("/api/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: serialized
      });

      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
        deduplicated?: boolean;
        document?: DocDto;
      };

      if (!res.ok || payload.ok === false) {
        throw new Error(payload.error || payload.message || `Ingest failed (HTTP ${res.status})`);
      }

      const savedDoc = payload.document;
      if (params.originalFile && params.sourceType === "pdf" && savedDoc) {
        await saveOriginalFile({
          doc_id: savedDoc.id || savedDoc.doc_id,
          name: params.originalFile.name,
          mime: params.originalFile.type,
          bytes: await params.originalFile.arrayBuffer(),
          saved_at: new Date().toISOString()
        });
      }

      if (payload.deduplicated) {
        setIngestStatus("");
        setDedupNotice(
          payload.message || `Already uploaded: "${params.title}" is already in this workspace.`
        );
      } else {
        setIngestStatus(
          payload.message ||
            `Saved "${savedDoc?.title || params.title}" (${params.pageCount ? `${params.pageCount} pages, ` : ""}${params.text.length.toLocaleString()} chars).`
        );
      }

      setPasteTitle("");
      setPasteText("");
      setShowPaste(false);
      await refreshNotebook();
    } catch (err) {
      setIngestStatus("");
      setIngestError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setIngesting(false);
    }
  };

  const handleSelectedFile = async (file: File) => {
    setIngesting(true);
    setIngestError("");
    setDedupNotice("");
    setEvictedBanner(false);
    try {
      if (file.size > 15 * 1024 * 1024) {
        setIngestStatus("");
        setIngestError(
          `File too large: "${file.name}" (${(file.size / (1024 * 1024)).toFixed(1)} MB) exceeds the 15 MB file limit.`
        );
        return;
      }
      setIngestStatus(`Parsing ${file.name}...`);
      const lower = file.name.toLowerCase();
      const isPdf = lower.endsWith(".pdf");
      const sourceType: "pdf" | "docx" | "txt" | "md" = isPdf
        ? "pdf"
        : lower.endsWith(".docx")
          ? "docx"
          : lower.endsWith(".md")
            ? "md"
            : "txt";
      const parsed = await parseBrowserFile(file);
      if ((isPdf && parsed.rawTextItemCount === 0) || !parsed.text.trim()) {
        setIngestStatus("");
        setIngestError(
          isPdf
            ? "This PDF appears to be scanned images; text-based PDFs only."
            : `No extractable text found in ${file.name}.`
        );
      } else {
        await ingestUnifiedDocument({
          title: parsed.title,
          text: parsed.text,
          pagesMap: parsed.pagesMap,
          pageCount: parsed.pageCount,
          sourceType,
          originalFile: file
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

  const streamQuery = async (qText: string) => {
    const trimmed = qText.trim();
    if (!trimmed) return;
    lastQuestionRef.current = trimmed;
    setSelectedSource(null);
    setPulsedIndex(null);
    dispatch({ type: "reset" });

    const res = await fetch("/api/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        q: trimmed,
        workspace: activeWsId,
        pinned_doc_ids: pinnedDocIds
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
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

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
        dispatch({ type: "sse", event: ev });
      }
    }

    dispatch({ type: "finish" });
  };

  const handleDeleteAll = async () => {
    await fetch("/api/notebook", { method: "DELETE" });
    await clearAllLocalData();
    setPinnedDocIds([]);
    setIngestStatus("");
    setDedupNotice("");
    setIngestError("");
    setNotebookError("");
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
      body: JSON.stringify({ name: newWsName.trim() })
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
    setMobilePane("sources");
    setSelectedSource(src);
    setPulsedIndex(src.index);
  };

  const desktopGridCols = `${leftOpen ? "280px" : "0px"} minmax(0, 1fr) ${rightOpen ? "400px" : "0px"}`;
  const hasServerLlm = configuredInfo === null || configuredInfo.has_llm !== false;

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
          <span className="cost-badge" title="Free-tier runtime ($0.00)">$0.00</span>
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
            aria-label={rightOpen ? "Collapse sources drawer" : "Expand sources drawer"}
            title={rightOpen ? "Collapse sources" : "Expand sources"}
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
            Files ({wsDocCount})
          </button>
        </div>
      </nav>

      {/* Three-Pane Main Workspace */}
      <main
        id="main-content"
        className="workspace-panes"
        style={{ gridTemplateColumns: desktopGridCols }}
      >
        {/* Left Sidebar: Workspaces, Upload & Document List */}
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
                  onClick={() => setActiveWsId(ws.id)}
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
                Drop PDF, DOCX, MD, TXT, or click to browse
              </span>
              <input
                ref={fileInputRef}
                type="file"
                aria-label="Upload File (PDF, DOCX, MD, TXT)"
                accept=".pdf,.docx,.md,.txt"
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
                style={{ width: "100%", fontSize: "0.8rem" }}
                onClick={() => setShowPaste((v) => !v)}
                aria-expanded={showPaste}
              >
                {showPaste ? "Hide paste notes" : "Paste text / notes"}
              </button>
            </div>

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
                  placeholder="Paste text, notes, or markdown..."
                  aria-label="Paste text to index"
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={ingesting || !pasteText.trim()}
                  onClick={() =>
                    void ingestUnifiedDocument({
                      title: pasteTitle.trim() || "Pasted Note",
                      text: pasteText,
                      sourceType: "paste"
                    })
                  }
                >
                  {ingesting ? "Saving..." : "Save Pasted Text"}
                </button>
              </div>
            )}

            {ingestStatus && (
              <div className="info-box" role="status" style={{ marginTop: 8, fontSize: "0.82rem" }}>
                {ingestStatus}
              </div>
            )}

            {dedupNotice && (
              <div
                className="banner banner-warn"
                role="status"
                style={{ marginTop: 8, fontSize: "0.82rem", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 6 }}
              >
                <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                  <Info size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{dedupNotice}</span>
                </div>
                <button
                  type="button"
                  className="btn-icon"
                  style={{ minHeight: 28, minWidth: 28 }}
                  onClick={() => setDedupNotice("")}
                  aria-label="Dismiss duplicate notice"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}

            {ingestError && (
              <div
                className="banner banner-error"
                role="alert"
                style={{ marginTop: 8, fontSize: "0.82rem", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 6 }}
              >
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
          </section>

          {/* Active Documents List & Workspace Char Meter */}
          <section>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 4, gap: 6 }}>
              <h2 style={{ margin: 0, fontSize: "0.9rem" }}>
                Workspace Docs ({wsDocCount})
              </h2>
              <span className="muted mono" style={{ fontSize: "0.72rem" }}>
                {wsCharsUsed.toLocaleString()} / {maxWorkspaceChars.toLocaleString()} ch
              </span>
            </div>

            <div
              role="progressbar"
              aria-label="Workspace character capacity"
              aria-valuenow={wsCharsUsed}
              aria-valuemin={0}
              aria-valuemax={maxWorkspaceChars}
              style={{
                height: 6,
                background: "var(--surface-alt)",
                borderRadius: 999,
                overflow: "hidden",
                marginBottom: 10,
                border: "1px solid var(--border)"
              }}
            >
              <div
                style={{
                  width: `${meterPct}%`,
                  height: "100%",
                  background: meterPct > 90 ? "var(--amber)" : "var(--accent)",
                  transition: "width 150ms ease"
                }}
              />
            </div>

            {wsDocs.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>No documents attached to this workspace.</p>
            ) : (
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
                {wsDocs.map((d) => {
                  const docKey = d.id || d.doc_id;
                  const docTitle = d.title || d.doc_title;
                  const pinned = pinnedDocIds.includes(docKey);
                  return (
                    <li key={docKey} className="card" style={{ padding: 10 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 6 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <FileText size={14} aria-hidden="true" style={{ flexShrink: 0, color: "var(--ink-muted)" }} />
                          <span
                            title={docTitle}
                            style={{ fontWeight: 600, fontSize: "0.84rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          >
                            {docTitle}
                          </span>
                        </div>
                        <span className="badge badge-ready">ready</span>
                      </div>

                      <div className="muted" style={{ fontSize: "0.76rem", marginTop: 3 }}>
                        {d.page_count ? `${d.page_count} pages · ` : ""}
                        {(d.char_count ?? 0).toLocaleString()} chars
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
                              pinned ? prev.filter((id) => id !== docKey) : [...prev, docKey]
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
                                doc_id: docKey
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
                            await fetch(`/api/notebook?doc_id=${encodeURIComponent(docKey)}`, {
                              method: "DELETE"
                            });
                            setPinnedDocIds((prev) => prev.filter((id) => id !== docKey));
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
                        <Plus size={12} aria-hidden="true" /> {d.title || d.doc_title}
                      </button>
                    ))}
                </div>
              </div>
            )}
          </section>
        </aside>

        {/* Center Canvas: Single Question Box + Answer + Visual */}
        <section
          aria-label="Ask a question and view answer"
          className={`pane-center ${mobilePane !== "notebook" ? "pane-hidden-mobile" : ""}`}
        >
          {notebookError && (
            <div className="banner banner-error" role="alert" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span>{notebookError}</span>
              <button
                type="button"
                className="btn-icon"
                style={{ minHeight: 28, minWidth: 28 }}
                onClick={() => setNotebookError("")}
                aria-label="Dismiss workspace sync error"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}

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

          {!hasServerLlm && (
            <div className="banner banner-warn" role="status">
              <strong>LLM API keys not set on server:</strong> Add <code>GEMINI_API_KEY</code> or <code>GROQ_API_KEY</code> in Environment Variables to enable answers.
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
                  placeholder="Ask a question across your workspace documents..."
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
            onRetry={() => {
              if (lastQuestionRef.current) void streamQuery(lastQuestionRef.current);
            }}
            onSelectCitation={handleSelectCitation}
          />
        </section>

        {/* Right Drawer: Verified Citations */}
        <aside
          aria-label="Source and inspection drawer"
          className={`pane-right ${mobilePane !== "sources" ? "pane-hidden-mobile" : ""}`}
          style={!rightOpen ? { display: "none" } : undefined}
        >
          <SourcesPanel
            sources={queryState.sources}
            selectedSource={selectedSource}
            pulsedIndex={pulsedIndex}
            onSelectSource={(s) => setSelectedSource(s)}
          />
        </aside>
      </main>

      {/* CI-Gated Privacy Modal */}
      <PrivacyBanner
        notices={notices}
        open={bannerOpen}
        onDismiss={() => {
          setBannerOpen(false);
          if (typeof window !== "undefined") {
            window.localStorage.setItem("inkwell_privacy_ack_v1", "1");
          }
        }}
      />

      {/* Settings & Data Management Modal */}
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
                Notebooks expire automatically 7 days after last activity. Use <strong>Delete my data</strong> to immediately clear all Upstash Redis session documents, cached answers, and local IndexedDB files.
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
