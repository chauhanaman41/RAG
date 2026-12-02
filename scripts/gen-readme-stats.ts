import fs from "node:fs";
import path from "node:path";
import { computeCapacityStats, getConfig } from "@inkwell/core";

export function renderCapacityMarkdown(): string {
  const cfg = getConfig();
  const stats = computeCapacityStats(cfg);
  const pools = cfg.limits.cloudflare_pools;
  const perIp = cfg.limits.per_ip;

  return [
    `| Pool / Limit | Budget | Estimated Capacity | Reset |`,
    `| --- | --- | --- | --- |`,
    `| Cloudflare Ingest Pool | ${pools.ingest.toLocaleString()} neurons/day | ~${stats.fullDocsPerDay} full 1,000-chunk docs or ~${stats.typicalDocsPerDay} typical 50K-token uploads | 00:00 UTC |`,
    `| Cloudflare Query Pool | ${pools.query.toLocaleString()} neurons/day | ~${stats.queriesPerDayNoRetry} queries (no retry, ${stats.neuronsPerQueryNoRetry}n) to ~${stats.queriesPerDayAllRetry} queries (all gray-band retries, ${stats.neuronsPerQueryRetry}n) | 00:00 UTC |`,
    `| Cloudflare Fallback LLM Pool | ${pools.fallback_llm.toLocaleString()} neurons/day | ~${stats.fallbackAnswersLlama8b} answers (\`llama-3.1-8b-instruct-fast\`) / ~${stats.fallbackAnswersGptOss120b} (\`gpt-oss-120b\`) | 00:00 UTC |`,
    `| Safety Buffer | ${pools.buffer.toLocaleString()} neurons/day | 10% shared headroom | 00:00 UTC |`,
    `| Per-IP Daily Ceilings | ${perIp.query_neurons_day} query / ${perIp.ingest_neurons_day} ingest neurons | ~${stats.perIpQueriesNoRetry}–${stats.perIpQueriesRetry} queries/day, ~${stats.perIpTypicalDocs} typical docs/day | 00:00 UTC |`,
    `| Burst Sliding Windows | ${perIp.queries_per_min} queries/min, ${perIp.docs_per_hr} docs/hr | Protects shared 8K TPM and neuron pools | Rolling |`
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
