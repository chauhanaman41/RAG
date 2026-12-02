"use client";

import { useState } from "react";
import { parseAnswerOutput, type RetrievedSource } from "@inkwell/core";
import type { QueryRunState } from "@/lib/sse-reducer";
import { SketchViz } from "./SketchViz";

function renderInlineCitations(
  text: string,
  sources: RetrievedSource[],
  onSelectCitation: (idx: number) => void
) {
  const parts = text.split(/(\[\d+\])/g);
  return parts.map((part, i) => {
    const m = part.match(/^\[(\d+)\]$/);
    if (!m) return <span key={i}>{part}</span>;
    const idx = Number(m[1]);
    const src = sources.find((s) => s.index === idx);
    return (
      <button
        key={i}
        type="button"
        className="cite-pill"
        aria-label={src ? `Citation ${idx}: ${src.doc_title}` : `Citation ${idx}`}
        onClick={() => onSelectCitation(idx)}
      >
        [{idx}]
      </button>
    );
  });
}

export function AnswerView({
  state,
  onFollowUp,
  onRetry,
  onInspectSource
}: {
  state: QueryRunState;
  onFollowUp: (q: string) => void;
  onRetry: () => void;
  onInspectSource: (source: RetrievedSource) => void;
}) {
  const [activeCite, setActiveCite] = useState<number | null>(null);

  // Strip fenced blocks cleanly while streaming or after completion
  const cleanProse = state.done
    ? parseAnswerOutput(state.answerRaw).markdown
    : state.answerRaw.replace(/```(?:viz|json)[\s\S]*$/i, "").trim();

  const weakSentenceSet = new Set(
    state.verifyChecks.filter((c) => c.weak).map((c) => c.sentence.trim())
  );

  const selectedSource =
    activeCite !== null ? state.sources.find((s) => s.index === activeCite) ?? null : null;

  if (!cleanProse && !state.running && !state.error && !state.routerInfo) {
    return (
      <div className="card" style={{ minHeight: 160, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <p className="muted" style={{ margin: 0 }}>
          Paste or upload documents on the left, then ask a question to get a grounded answer with clickable citations and sketch visuals.
        </p>
      </div>
    );
  }

  return (
    <section className="card" aria-label="Answer">
      {state.routerInfo?.banner && (
        <div className="banner banner-warn" role="status">
          {state.routerInfo.banner}
        </div>
      )}

      {state.correction && (
        <div className="banner" role="status" style={{ fontSize: "0.84rem" }}>
          <strong>0-LLM-Call Retry:</strong> {state.correction.reason}
        </div>
      )}

      {state.verifyUnchecked && state.sources.length > 0 && (
        <div className="muted" style={{ marginBottom: 8 }}>
          Relevance check unavailable (unchecked mode).
        </div>
      )}

      <div style={{ whiteSpace: "pre-wrap", fontSize: "1rem" }} aria-live="polite">
        {cleanProse.split(/(?<=[.!?])\s+/).map((sentence, idx) => {
          const isWeak = weakSentenceSet.has(sentence.trim());
          return (
            <span
              key={idx}
              className={isWeak ? "weak-verify" : undefined}
              title={isWeak ? "Low relevance match against cited source" : undefined}
            >
              {renderInlineCitations(sentence, state.sources, (n) =>
                setActiveCite((prev) => (prev === n ? null : n))
              )}{" "}
            </span>
          );
        })}
      </div>

      {weakSentenceSet.size > 0 && (
        <div className="muted" style={{ marginTop: 8, color: "var(--amber)" }}>
          Amber wavy underline indicates a &ldquo;Low relevance match&rdquo; flagged by the post-answer verifier.
        </div>
      )}

      {selectedSource && (
        <div
          className="banner"
          role="dialog"
          aria-label={`Source ${selectedSource.index} snippet`}
          style={{ marginTop: 12, background: "var(--accent-soft)", borderColor: "var(--accent)" }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong>
              [{selectedSource.index}] {selectedSource.doc_title}
              {selectedSource.page ? ` (p. ${selectedSource.page})` : ""}
            </strong>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn" onClick={() => onInspectSource(selectedSource)}>
                Inspect Source
              </button>
              <button type="button" className="btn" onClick={() => setActiveCite(null)}>
                Close
              </button>
            </div>
          </div>
          <p style={{ margin: "8px 0 0", fontSize: "0.9rem" }}>
            {selectedSource.text.slice(0, selectedSource.highlight_start)}
            <mark className="highlight-span">
              {selectedSource.text.slice(selectedSource.highlight_start, selectedSource.highlight_end)}
            </mark>
            {selectedSource.text.slice(selectedSource.highlight_end)}
          </p>
        </div>
      )}

      {state.viz && <SketchViz viz={state.viz} grounded={state.vizGrounded} />}

      {state.error && (
        <div className="banner banner-error" role="alert" style={{ marginTop: 12 }}>
          <div>{state.error.message}</div>
          {state.error.retryable && (
            <button
              type="button"
              className="btn"
              style={{ marginTop: 8 }}
              onClick={onRetry}
            >
              Retry Query
            </button>
          )}
        </div>
      )}

      {state.done && state.done.follow_ups.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div className="muted" style={{ marginBottom: 6 }}>Follow-up questions:</div>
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
