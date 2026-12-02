"use client";

import type { ModeId, PrivacyNotices } from "@inkwell/core";

interface PrivacyBannerProps {
  notices: PrivacyNotices | null;
  mode: ModeId;
  open: boolean;
  onDismiss: () => void;
}

export function PrivacyBanner({ notices, mode, open, onDismiss }: PrivacyBannerProps) {
  if (!open || !notices) return null;

  return (
    <aside
      className="banner"
      role="region"
      aria-label="Privacy and data handling notice"
    >
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 260px" }}>
          <strong>Privacy &amp; Free-Tier Data Notice ({mode === "private" ? "Private Mode" : "Standard Mode"})</strong>
          <p style={{ margin: "6px 0" }}>{notices.all_modes}</p>
          <p style={{ margin: "6px 0 0" }}>
            {mode === "private" ? notices.private : notices.standard}
          </p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={onDismiss}
          aria-label="Dismiss privacy notice"
        >
          Acknowledge
        </button>
      </div>
    </aside>
  );
}
