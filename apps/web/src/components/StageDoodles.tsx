"use client";

import type { StageTiming } from "@/lib/sse-reducer";

const STAGE_LABELS: Record<string, string> = {
  guard: "Guard & Geo",
  plan: "Plan",
  retrieve: "Hybrid + MMR",
  rerank: "Rerank & Gate",
  generate: "Generate",
  verify: "Verify Citations"
};

export function StageDoodles({
  stages,
  running
}: {
  stages: StageTiming[];
  running: boolean;
}) {
  if (stages.length === 0 && !running) return null;

  return (
    <div
      className="stage-strip"
      role="status"
      aria-live="polite"
      aria-label="Live retrieval and generation stages"
    >
      {stages.map((s) => (
        <span
          key={s.stage}
          className="stage-chip"
          data-status={s.status}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            aria-hidden="true"
            className={s.status === "running" ? "doodle-anim" : undefined}
          >
            {s.status === "done" ? (
              <path
                d="M3 8.5 L6.5 12 L13 4.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            ) : (
              <circle
                cx="8"
                cy="8"
                r="5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeDasharray="18 10"
              />
            )}
          </svg>
          <span>{STAGE_LABELS[s.stage] ?? s.stage}</span>
          {typeof s.ms === "number" && <span className="muted">{s.ms}ms</span>}
        </span>
      ))}
    </div>
  );
}
