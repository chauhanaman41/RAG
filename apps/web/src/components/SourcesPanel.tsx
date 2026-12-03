"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Eye, EyeOff, FileText } from "lucide-react";
import type { RetrievedSource } from "@inkwell/core";
import { getOriginalFile } from "@/lib/idb";

function buildSmartExcerpt(source: RetrievedSource, expanded: boolean) {
  const text = source.text;
  if (expanded || text.length <= 280) {
    return {
      prefixEllipsis: false,
      suffixEllipsis: false,
      before: text.slice(0, source.highlight_start),
      match: text.slice(source.highlight_start, source.highlight_end),
      after: text.slice(source.highlight_end)
    };
  }

  const winStart = Math.max(0, source.highlight_start - 60);
  const winEnd = Math.min(text.length, Math.max(source.highlight_end + 80, winStart + 260));
  return {
    prefixEllipsis: winStart > 0,
    suffixEllipsis: winEnd < text.length,
    before: text.slice(winStart, source.highlight_start),
    match: text.slice(source.highlight_start, Math.min(winEnd, source.highlight_end)),
    after: text.slice(Math.min(winEnd, source.highlight_end), winEnd)
  };
}

export function SourcesPanel({
  sources,
  unreranked,
  selectedSource,
  pulsedIndex,
  onSelectSource
}: {
  sources: RetrievedSource[];
  unreranked: boolean;
  selectedSource: RetrievedSource | null;
  pulsedIndex: number | null;
  onSelectSource: (s: RetrievedSource | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cardRefs = useRef<Map<number, HTMLLIElement>>(new Map());
  const [expandedChunks, setExpandedChunks] = useState<Set<string>>(new Set());
  const [pdfNotice, setPdfNotice] = useState<string>("");

  useEffect(() => {
    if (pulsedIndex === null) return;
    const el = cardRefs.current.get(pulsedIndex);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [pulsedIndex]);

  useEffect(() => {
    let cancelled = false;
    async function renderPdf() {
      setPdfNotice("");
      const canvas = canvasRef.current;
      if (!canvas || !selectedSource || !selectedSource.page) return;
      const orig = await getOriginalFile(selectedSource.doc_id);
      if (!orig || !orig.name.toLowerCase().endsWith(".pdf")) {
        if (!cancelled) setPdfNotice("Original PDF not stored in browser IndexedDB for this session.");
        return;
      }
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const doc = await pdfjs.getDocument({
          data: new Uint8Array(orig.bytes),
          isEvalSupported: false,
          cMapUrl: "/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/standard_fonts/"
        }).promise;
        const page = await doc.getPage(selectedSource.page);
        const viewport = page.getViewport({ scale: 1.25 });
        const ctx = canvas.getContext("2d");
        if (!ctx || cancelled) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: ctx, viewport }).promise;
        if (selectedSource.bbox && !cancelled) {
          ctx.strokeStyle = "#D97706";
          ctx.lineWidth = 3;
          ctx.fillStyle = "rgba(254, 243, 199, 0.45)";
          const bx = selectedSource.bbox.x * viewport.width;
          const by = selectedSource.bbox.y * viewport.height;
          const bw = selectedSource.bbox.w * viewport.width;
          const bh = selectedSource.bbox.h * viewport.height;
          ctx.fillRect(bx, by, bw, bh);
          ctx.strokeRect(bx, by, bw, bh);
        }
      } catch {
        if (!cancelled) setPdfNotice("Could not render PDF page preview.");
      }
    }
    void renderPdf();
    return () => {
      cancelled = true;
    };
  }, [selectedSource]);

  return (
    <section aria-label="Retrieved sources">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 10 }}>
        <h2 style={{ margin: 0, fontSize: "0.96rem" }}>
          Sources ({sources.length}){unreranked ? " · Unreranked (Rung 3)" : ""}
        </h2>
      </div>

      {sources.length === 0 ? (
        <div className="info-box muted">No sources retrieved yet. Ask a question to inspect matched passages.</div>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 10 }}>
          {sources.map((s) => {
            const isExpanded = expandedChunks.has(s.chunk_id);
            const excerpt = buildSmartExcerpt(s, isExpanded);
            const isNeighbor = s.match_type === "neighbor";
            const isSelected = selectedSource?.chunk_id === s.chunk_id;
            const badgeText = isNeighbor
              ? s.expanded_from
                ? `Expanded from [${s.expanded_from}]`
                : "Context neighbor"
              : s.rerank_score !== null
                ? `Match ${(s.rerank_score * 100).toFixed(0)}%`
                : s.why && s.why !== "retrieved"
                  ? s.why
                  : "Matched";

            return (
              <li
                key={s.chunk_id}
                ref={(el) => {
                  if (el) cardRefs.current.set(s.index, el);
                  else cardRefs.current.delete(s.index);
                }}
                className={`card ${pulsedIndex === s.index ? "source-pulse" : ""}`}
                style={{
                  padding: 12,
                  background: isSelected ? "var(--accent-soft)" : "var(--surface)"
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className="badge mono">[{s.index}]</span>
                      <FileText size={14} aria-hidden="true" style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
                      <strong style={{ fontSize: "0.86rem", wordBreak: "break-word" }}>{s.doc_title}</strong>
                      {s.page && <span className="muted">p. {s.page}</span>}
                    </div>
                    {s.heading_path.length > 0 && (
                      <div className="muted" style={{ fontSize: "0.76rem", marginTop: 2 }}>
                        {s.heading_path.join(" / ")}
                      </div>
                    )}
                  </div>

                  <span className="badge" title={s.why}>
                    {badgeText}
                  </span>
                </div>

                <p style={{ margin: "8px 0 0", fontSize: "0.85rem", color: "var(--ink-secondary)", lineHeight: 1.5 }}>
                  {excerpt.prefixEllipsis ? "…" : ""}
                  {excerpt.before}
                  {excerpt.match && <mark className="highlight-span">{excerpt.match}</mark>}
                  {excerpt.after}
                  {excerpt.suffixEllipsis ? "…" : ""}
                </p>

                <div className="pill-row" style={{ marginTop: 8 }}>
                  {s.text.length > 280 && (
                    <button
                      type="button"
                      className="btn"
                      style={{ minHeight: 36, padding: "4px 10px", fontSize: "0.78rem" }}
                      onClick={() =>
                        setExpandedChunks((prev) => {
                          const next = new Set(prev);
                          if (isExpanded) next.delete(s.chunk_id);
                          else next.add(s.chunk_id);
                          return next;
                        })
                      }
                    >
                      {isExpanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                      <span>{isExpanded ? "Show snippet" : "Show full chunk"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    style={{ minHeight: 36, padding: "4px 10px", fontSize: "0.78rem" }}
                    onClick={() => onSelectSource(isSelected ? null : s)}
                  >
                    {isSelected ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
                    <span>{isSelected ? "Hide inspect" : "Inspect"}</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {selectedSource && selectedSource.page && (
        <div className="card" style={{ marginTop: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong>PDF Page {selectedSource.page} Preview</strong>
            <button type="button" className="btn" onClick={() => onSelectSource(null)}>
              Close PDF
            </button>
          </div>
          {pdfNotice ? (
            <p className="muted">{pdfNotice}</p>
          ) : (
            <canvas
              ref={canvasRef}
              style={{ maxWidth: "100%", height: "auto", marginTop: 8, border: "1px solid var(--border)" }}
            />
          )}
        </div>
      )}
    </section>
  );
}
