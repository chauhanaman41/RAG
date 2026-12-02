import { ShieldCheck, X } from "lucide-react";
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
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="privacy-dialog-title"
    >
      <div className="modal-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ShieldCheck size={18} aria-hidden="true" />
            <h2 id="privacy-dialog-title" style={{ margin: 0, fontSize: "1.05rem" }}>
              Privacy &amp; Free-Tier Data Notice ({mode === "private" ? "Private Mode" : "Standard Mode"})
            </h2>
          </div>
          <button
            type="button"
            className="btn-icon"
            onClick={onDismiss}
            aria-label="Close privacy notice"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div style={{ marginTop: 12, display: "grid", gap: 10, fontSize: "0.9rem", color: "var(--ink-secondary)" }}>
          <p style={{ margin: 0 }}>{notices.all_modes}</p>
          <div className="info-box">
            <strong>Active Inference Policy:</strong>{" "}
            {mode === "private" ? notices.private : notices.standard}
          </div>
        </div>

        <div style={{ marginTop: 16, display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onDismiss}
            aria-label="Dismiss privacy notice"
          >
            Acknowledge
          </button>
        </div>
      </div>
    </div>
  );
}
