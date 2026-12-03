"use client";

import React from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { parseAnswerOutput, stripStreamingFences, type RetrievedSource, type VerifyResult } from "@inkwell/core";
import type { QueryRunState } from "@/lib/sse-reducer";
import { SketchViz } from "./SketchViz";

function highlightWeakClaims(
  node: React.ReactNode,
  weakChecks: VerifyResult[]
): React.ReactNode {
  if (weakChecks.length === 0) return node;
  if (typeof node === "string") {
    for (const wc of weakChecks) {
      const cleanSentence = wc.sentence.replace(/\[\d+\]/g, "").trim();
      if (!cleanSentence || cleanSentence.length < 12) continue;
      const needle = cleanSentence.slice(0, 48);
      const idx = node.indexOf(needle);
      if (idx >= 0) {
        const end = Math.min(node.length, idx + cleanSentence.length);
        return (
          <>
            {node.slice(0, idx)}
            <span
              className="weak-verify"
              title={`Low relevance match (verifier score: ${wc.min_score.toFixed(2)}) — verify directly against the cited passage.`}
            >
              {node.slice(idx, end)}
            </span>
            {node.slice(end)}
          </>
        );
      }
    }
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((child, i) => (
      <React.Fragment key={i}>{highlightWeakClaims(child, weakChecks)}</React.Fragment>
    ));
  }
  return node;
}

export function AnswerView({
  state,
  onFollowUp,
  onRetry,
  onSelectCitation
}: {
  state: QueryRunState;
  onFollowUp: (q: string) => void;
  onRetry: () => void;
  onSelectCitation: (source: RetrievedSource) => void;
}) {
  const streamed = stripStreamingFences(state.answerRaw);
  const cleanProse = state.done
    ? parseAnswerOutput(state.answerRaw).markdown
    : streamed.prose;

  const weakChecks = state.verifyChecks.filter((c) => c.weak);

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

      {state.correction && (
        <div className="info-box" role="status" style={{ marginBottom: 12 }}>
          <strong>0-LLM-Call Retry:</strong> {state.correction.reason}
        </div>
      )}

      {state.verifyUnchecked && state.sources.length > 0 && (
        <div className="muted" style={{ marginBottom: 8 }}>
          Relevance check unavailable (unchecked mode).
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
                    aria-label={src ? `Citation ${idx}: ${src.doc_title}` : `Citation ${idx}`}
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
            },
            p({ children }) {
              return <p>{highlightWeakClaims(children, weakChecks)}</p>;
            },
            li({ children }) {
              return <li>{highlightWeakClaims(children, weakChecks)}</li>;
            }
          }}
        >
          {markdownWithCites}
        </ReactMarkdown>
      </div>

      {streamed.sketchingViz && state.running && (
        <div className="info-box" style={{ marginTop: 10 }}>
          Sketching visual...
        </div>
      )}

      {weakChecks.length > 0 && (
        <div className="muted" style={{ marginTop: 8, color: "var(--amber)" }}>
          Dotted amber underline indicates a low relevance verifier match; hover to inspect score.
        </div>
      )}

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
                  [{src.index}] {src.doc_title} (p. {src.page ?? 1})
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

      {state.done && state.done.follow_ups.length > 0 && (
        <div style={{ marginTop: 14, borderTop: "1px solid var(--border)", paddingTop: 12 }}>
          <div className="muted" style={{ marginBottom: 6 }}>Follow-up questions</div>
          <div className="pill-row">
            {state.done.follow_ups.map((fu, i) => (
              <button
                key={i}
                type="button"
                className="btn"
                onClick={() => onFollowUp(fu)}
              >
                {fu}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
