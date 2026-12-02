"use client";

import { useEffect, useRef, useState } from "react";
import type { RetrievedSource } from "@inkwell/core";
import { getOriginalFile } from "@/lib/idb";

export function SourcesPanel({
  sources,
  unreranked,
  selectedSource,
  onSelectSource
}: {
  sources: RetrievedSource[];
  unreranked: boolean;
  selectedSource: RetrievedSource | null;
  onSelectSource: (s: RetrievedSource | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [pdfNotice, setPdfNotice] = useState<string>("");

  useEffect(() => {
    let cancelled = false;
    async function renderPdf() {
      setPdfNotice("");
      const canvas = canvasRef.current;
      if (!canvas || !selectedSource || !selectedSource.page) return;
      const orig = await getOriginalFile(selectedSource.doc_id);
      if (!orig || !orig.name.toLowerCase().endsWith(".pdf")) {
        if (!cancelled) setPdfNotice("Original PDF not found in browser IndexedDB for this session.");
        return;
      }
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const doc = await pdfjs.getDocument({
          data: new Uint8Array(orig.bytes),
          isEvalSupported: false
        }).promise;
        const page = await doc.getPage(selectedSource.page);
        const viewport = page.getViewport({ scale: 1.25 });
        const ctx = canvas.getContext("2d");
        if (!ctx || cancelled) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: ctx, viewport }).promise;
        if (selectedSource.bbox && !cancelled) {
          ctx.strokeStyle = "#d97706";
          ctx.lineWidth = 3;
          ctx.fillStyle = "rgba(254, 240, 138, 0.35)";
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
    <section className="card" aria-label="Retrieved sources" style={{ marginTop: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0, fontSize: "1.05rem" }}>
          Sources ({sources.length}){unreranked ? " — Unreranked (Rung 3)" : ""}
        </h2>
      </div>

      {sources.length === 0 ? (
        <p className="muted" style={{ marginBottom: 0 }}>No sources retrieved yet.</p>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, margin: "10px 0 0", display: "grid", gap: 10 }}>
          {sources.map((s) => (
            <li
              key={s.chunk_id}
              className="card"
              style={{
                background:
                  selectedSource?.chunk_id === s.chunk_id ? "var(--accent-soft)" : "var(--surface-alt)"
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <strong>
                  [{s.index}] {s.doc_title}
                  {s.heading_path.length ? ` — ${s.heading_path.join(" / ")}` : ""}
                </strong>
                <div className="pill-row">
                  <span className="muted" title="Why this source">
                    Why: {s.why ?? `score=${s.score.toFixed(2)}`}
                  </span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      onSelectSource(selectedSource?.chunk_id === s.chunk_id ? null : s)
                    }
                  >
                    {selectedSource?.chunk_id === s.chunk_id ? "Hide" : "Inspect"}
                  </button>
                </div>
              </div>
              <p style={{ margin: "8px 0 0", fontSize: "0.9rem" }}>
                {s.text.slice(0, s.highlight_start)}
                <mark className="highlight-span">
                  {s.text.slice(s.highlight_start, s.highlight_end)}
                </mark>
                {s.text.slice(s.highlight_end)}
              </p>
            </li>
          ))}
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
