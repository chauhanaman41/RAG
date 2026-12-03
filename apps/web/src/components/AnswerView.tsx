"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { parseAnswerOutput, stripStreamingFences, type RetrievedSource } from "@inkwell/core";
import type { QueryRunState } from "@/lib/sse-reducer";
import { SketchViz } from "./SketchViz";

function formatSourceLocation(src: RetrievedSource): string {
  const num = src.page ?? 1;
  return src.is_paginated === false ? `section ${num}` : `p. ${num}`;
}

export function AnswerView({
  state,
  onRetry,
  onSelectCitation
}: {
  state: QueryRunState;
  onRetry: () => void;
  onSelectCitation: (source: RetrievedSource) => void;
}) {
  const streamed = stripStreamingFences(state.answerRaw);
  const cleanProse = state.done
    ? parseAnswerOutput(state.answerRaw).markdown
    : streamed.prose;

  // Rewrite [n] citations to internal markdown links handled as interactive buttons
  const markdownWithCites = cleanProse.replace(/\[(\d+)\]/g, "[[$1]](#inkwell-cite-$1)");

  if (!cleanProse && !state.running && !state.error && !state.routerInfo) {
    return (
      <div className="card" style={{ padding: "28px 20px", textAlign: "center" }}>
        <p style={{ margin: 0, fontWeight: 600 }}>Ready to explore your sources</p>
        <p className="muted" style={{ margin: "6px 0 0" }}>
          Drop a PDF, DOCX, MD, or TXT file, or paste notes in the sidebar, then ask any question above.
        </p>
      </div>
    );
  }

  return (
    <section className="card" aria-label="Answer">
      {state.routerInfo?.banner && (
        <div className="banner banner-warn" role="status" style={{ marginBottom: 12 }}>
          {state.routerInfo.banner}
        </div>
      )}

      <div className="markdown-prose" aria-live="polite">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            a({ href, children }) {
              if (href && href.startsWith("#inkwell-cite-")) {
                const idx = Number(href.replace("#inkwell-cite-", ""));
                const src = state.sources.find((s) => s.index === idx);
                return (
                  <button
                    type="button"
                    className="cite-pill"
                    aria-label={src ? `Citation ${idx}: ${src.doc_title} (${formatSourceLocation(src)})` : `Citation ${idx}`}
                    onClick={() => src && onSelectCitation(src)}
                  >
                    [{idx}]
                  </button>
                );
              }
              return (
                <a href={href} target="_blank" rel="noreferrer">
                  {children}
                </a>
              );
            }
          }}
        >
          {markdownWithCites}
        </ReactMarkdown>
      </div>

      {state.sources.length > 0 && (
        <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--border)" }}>
          <div className="muted" style={{ fontSize: "0.78rem", marginBottom: 6 }}>
            Verified citations
          </div>
          <div className="pill-row">
            {state.sources.map((src) => (
              <button
                key={src.chunk_id}
                type="button"
                className="btn"
                style={{ minHeight: 32, padding: "2px 10px", fontSize: "0.78rem" }}
                onClick={() => onSelectCitation(src)}
              >
                <span>
                  [{src.index}] {src.doc_title} ({formatSourceLocation(src)})
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {state.viz && <SketchViz viz={state.viz} grounded={state.vizGrounded} />}

      {state.error && (
        <div className="banner banner-error" role="alert" style={{ marginTop: 12 }}>
          <div>{state.error.message}</div>
          {state.error.retryable && (
            <button type="button" className="btn" style={{ marginTop: 8 }} onClick={onRetry}>
              Retry Query
            </button>
          )}
        </div>
      )}
    </section>
  );
}
