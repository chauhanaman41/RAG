import fs from "node:fs";
import path from "node:path";
import {
  auditPrivacyNotices,
  buildPrivacyNotices,
  getConfig,
  validateProviderRegister
} from "@inkwell/core";
import { renderCapacityMarkdown } from "./gen-readme-stats";

async function checkUrls(urls: string[]): Promise<string[]> {
  const failures: string[] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok && res.status !== 405) {
        const getRes = await fetch(url, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(8000)
        });
        if (!getRes.ok) failures.push(`${getRes.status} ${url}`);
      }
    } catch (err) {
      failures.push(`ERR ${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failures;
}

function scanForLeakedSecrets(): string[] {
  const secretPatterns = [
    /\bcfut_[A-Za-z0-9]{10,}/,
    /\bgsk_[A-Za-z0-9]{10,}/,
    /\bAQ\.[A-Za-z0-9_-]{10,}/,
    /\bgQAAAAAA[A-Za-z0-9_-]{10,}/,
    /\beyJhbGciOi[A-Za-z0-9_.-]{15,}/
  ];
  const roots = [
    ".env.example",
    "README.md",
    "SUBMISSION.md",
    "config",
    "packages",
    "apps/web/src",
    "apps/web/.next/static"
  ];
  const hits: string[] = [];

  const walk = (target: string) => {
    if (!fs.existsSync(target)) return;
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) {
        if (entry === "node_modules") continue;
        walk(path.join(target, entry));
      }
      return;
    }
    const content = fs.readFileSync(target, "utf8");
    for (const pat of secretPatterns) {
      if (pat.test(content)) {
        hits.push(`Potential secret pattern ${pat} found in ${target}`);
      }
    }
  };

  for (const r of roots) walk(path.resolve(process.cwd(), r));
  return hits;
}

function validateProvidersScope(errors: string[], cfg = getConfig().providers): void {
  const ids = new Set(cfg.providers.map((p) => p.id));
  const expected = ["gemini", "groq", "upstash", "vercel"];
  for (const reqId of expected) {
    if (!ids.has(reqId)) {
      errors.push(`Provider register missing required v1 provider "${reqId}".`);
    }
  }
  for (const removed of ["qdrant", "cloudflare", "jina", "cohere"]) {
    if (ids.has(removed)) {
      errors.push(`Provider register still lists removed provider "${removed}".`);
    }
  }
}

async function main() {
  const cfg = getConfig();
  const errors: string[] = [];

  // 0. Ensure zero secrets leaked into tracked files, configs, or client bundles
  errors.push(...scanForLeakedSecrets());

  // 1. Validate provider register schema, scope (Gemini/Groq/Upstash/Vercel only) & 90-day freshness
  const regCheck = validateProviderRegister(cfg.providers);
  errors.push(...regCheck.errors);
  validateProvidersScope(errors, cfg.providers);

  // 2. Audit generated privacy notices against register
  const notices = buildPrivacyNotices(cfg.providers);
  const noticeCheck = auditPrivacyNotices(notices, cfg.providers);
  errors.push(...noticeCheck.errors);

  // 3. Verify README.md generated capacity figures match config/
  const readmePath = path.resolve(process.cwd(), "README.md");
  if (fs.existsSync(readmePath)) {
    const readme = fs.readFileSync(readmePath, "utf8").replace(/\r\n/g, "\n");
    const expectedBlock = renderCapacityMarkdown().replace(/\r\n/g, "\n");
    if (!readme.includes(expectedBlock)) {
      errors.push("README.md capacity table is out of sync with config/. Run npm run gen:readme.");
    }
  }

  // 4. Optional live HTTP link check for canonical register URLs
  if (process.argv.includes("--check-links")) {
    const urls = cfg.providers.providers.map((p) => p.source_url);
    const linkErrors = await checkUrls(urls);
    errors.push(...linkErrors.map((e) => `Register URL check failed: ${e}`));
  }

  if (errors.length > 0) {
    console.error("CI check failed:\n" + errors.map((e) => ` - ${e}`).join("\n"));
    process.exit(1);
  }
  console.log("CI check passed: provider register (Gemini/Groq/Upstash/Vercel), privacy notices, and capacity config verified.");
}

void main();
