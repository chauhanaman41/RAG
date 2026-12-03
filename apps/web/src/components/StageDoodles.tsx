"use client";

import { useState } from "react";
import { Check, ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import type { StageTiming } from "@/lib/sse-reducer";

const STAGE_LABELS: Record<string, string> = {
  guard: "Checking access",
  plan: "Planning",
  retrieve: "Searching sources",
  rerank: "Reranking",
  generate: "Writing answer",
  verify: "Verifying citations"
};

export function StageDoodles({
  stages,
  running,
  totalMs,
  sourceCount
}: {
  stages: StageTiming[];
  running: boolean;
  totalMs?: number | null;
  sourceCount: number;
}) {
  const [expanded, setExpanded] = useState(false);

  if (stages.length === 0 && !running) return null;

  if (!running && totalMs !== undefined && totalMs !== null) {
    return (
      <div style={{ marginTop: 8 }}>
        <button
          type="button"
          className="seg-btn"
          style={{
            background: "var(--surface-alt)",
            border: "1px solid var(--border)",
            fontSize: "0.8rem",
            padding: "4px 10px"
          }}
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          <Check size={14} aria-hidden="true" style={{ color: "var(--ok)" }} />
          <span>
            Completed in {(totalMs / 1000).toFixed(2)}s · {sourceCount} source{sourceCount === 1 ? "" : "s"}
          </span>
          {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        </button>

        {expanded && (
          <div className="stepper-line" style={{ marginTop: 6 }}>
            {stages.map((s, i) => (
              <span key={s.stage} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                {i > 0 && <ChevronRight size={12} aria-hidden="true" />}
                <span>{STAGE_LABELS[s.stage] ?? s.stage}</span>
                {typeof s.ms === "number" && <span className="mono muted">({s.ms}ms)</span>}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="stepper-line"
      role="status"
      aria-live="polite"
      aria-label="Live retrieval and generation stages"
      style={{ marginTop: 10 }}
    >
      <Loader2 size={14} className="doodle-anim" aria-hidden="true" style={{ color: "var(--accent)" }} />
      {stages.map((s, idx) => (
        <span key={s.stage} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          {idx > 0 && <ChevronRight size={12} aria-hidden="true" />}
          <span
            style={{
              fontWeight: s.status === "running" ? 600 : 400,
              color: s.status === "running" ? "var(--accent)" : "var(--ink-secondary)"
            }}
          >
            {STAGE_LABELS[s.stage] ?? s.stage}
          </span>
        </span>
      ))}
    </div>
  );
}
