import fs from "node:fs";
import path from "node:path";
import { computeCapacityStats, getConfig } from "@inkwell/core";

export function renderCapacityMarkdown(): string {
  const cfg = getConfig();
  const stats = computeCapacityStats(cfg);

  return [
    `| Resource / Quota | Free-Tier Cap | Details | Reset |`,
    `| --- | --- | --- | --- |`,
    `| Workspace Text Cap | ${stats.maxWorkspaceChars.toLocaleString()} chars/workspace | Up to ${stats.maxWorkspaces} workspaces/session, max ${(stats.maxFileBytes / (1024 * 1024)).toFixed(0)} MB file upload | Per workspace |`,
    `| Primary LLM (Gemini) | ${(stats.geminiContextChars / 1000).toFixed(0)}k chars full context | Sends full workspace page-marked text with JSON schema enforcement | Midnight PT |`,
    `| Fallback LLM (Groq) | ${stats.groqTpm.toLocaleString()} TPM / ${stats.groqTpd.toLocaleString()} TPD | Triggered on Gemini 429/5xx; trims to ${(stats.groqContextChars / 1000).toFixed(0)}k keyword-matched chars | Daily 00:00 UTC |`,
    `| Storage & Cache (Upstash Redis) | ${stats.ttlDays}-day session TTL | Stores per-page doc text + ${Math.round(stats.cacheTtlSeconds / 3600)}h exact-query cache; hourly activity refresh | Rolling |`,
    `| Per-IP Rate Limits | ${stats.queriesPerMin} queries/min, ${stats.docsPerHr} docs/hr | Protects Gemini/Groq free quotas and Redis writes | Sliding window |`
  ].join("\n");
}

function main() {
  const readmePath = path.resolve(process.cwd(), "README.md");
  const startMarker = "<!-- GENERATED:CAPACITY_START -->";
  const endMarker = "<!-- GENERATED:CAPACITY_END -->";

  if (!fs.existsSync(readmePath)) {
    console.error("README.md not found");
    process.exit(1);
  }
  const raw = fs.readFileSync(readmePath, "utf8");
  const startIdx = raw.indexOf(startMarker);
  const endIdx = raw.indexOf(endMarker);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    console.error("Capacity markers missing in README.md");
    process.exit(1);
  }

  const next =
    raw.slice(0, startIdx + startMarker.length) +
    "\n" +
    renderCapacityMarkdown() +
    "\n" +
    raw.slice(endIdx);
  fs.writeFileSync(readmePath, next, "utf8");
  console.log("Updated README.md capacity figures from config/.");
}

if (process.argv[1]?.includes("gen-readme-stats")) {
  main();
}
