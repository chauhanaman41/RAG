import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "@inkwell/core";
import { ProviderRouter, runUnifiedIngest, UpstashStateStore } from "@inkwell/providers";

function loadEnvSafe(): void {
  for (const rel of [".env", "apps/web/.env", ".env.local", "apps/web/.env.local"]) {
    const full = path.resolve(process.cwd(), rel);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]!]) {
        process.env[m[1]!] = m[2]!.replace(/^['"]|['"]$/g, "");
      }
    }
  }
}

async function redisCmd(url: string, token: string, args: Array<string | number>): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(args)
  });
  const json = (await res.json()) as { result: unknown; error?: string };
  if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
  return json.result;
}

async function main() {
  loadEnvSafe();
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) {
    console.error("Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN.");
    process.exit(1);
  }

  const redis = new UpstashStateStore(url, token);
  const router = new ProviderRouter({ state: redis });

  const makePages120 = (): Record<string, string> => {
    const pages: Record<string, string> = {};
    for (let p = 1; p <= 120; p++) {
      pages[String(p)] = `Page ${p}: ` + "x".repeat(2400);
    }
    return pages;
  };

  const cases: Array<{ name: string; sessionId: string; pages: Record<string, string> }> = [
    { name: "(a) 295k Latin", sessionId: `stress_latin_${Date.now()}`, pages: { "1": "a".repeat(295_000) } },
    { name: "(b) 295k Devanagari/Telugu (3B/char)", sessionId: `stress_indic_${Date.now()}`, pages: { "1": "क".repeat(150_000), "2": "క".repeat(145_000) } },
    { name: "(c) 120 pages", sessionId: `stress_120p_${Date.now()}`, pages: makePages120() }
  ];

  let allPassed = true;
  try {
    for (const c of cases) {
      const expectedText = Object.keys(c.pages)
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => c.pages[k]!)
        .join("\n\n");
      const expectedSha = await sha256Hex(expectedText);

      const t0 = Date.now();
      const ing = await runUnifiedIngest({
        router,
        sessionId: c.sessionId,
        ip: "127.0.0.1",
        input: {
          title: `${c.name}.txt`,
          workspace_id: "default",
          pages: c.pages,
          page_count: Object.keys(c.pages).length,
          source_type: "pdf"
        }
      });

      if (!ing.ok || !ing.document) {
        console.log(`[FAIL] ${c.name}: ingest error: ${ing.message}`);
        allPassed = false;
        continue;
      }

      const loaded = await redis.getDocumentContent(c.sessionId, ing.document.id);
      if (!loaded) {
        console.log(`[FAIL] ${c.name}: getDocumentContent returned null`);
        allPassed = false;
        continue;
      }

      const actualText = Object.keys(loaded.pages)
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => loaded.pages[k]!)
        .join("\n\n");
      const actualSha = await sha256Hex(actualText);

      const docKey = `doc:${c.sessionId}:${ing.document.id}`;
      const manifestRaw = await redis.getJson<{ parts?: number }>(docKey);
      const ttlBase = Number(await redisCmd(url, token, ["TTL", docKey]));
      let ttlValid = ttlBase >= 604_700 && ttlBase <= 604_800;
      const partCount = manifestRaw?.parts ?? 1;
      if (manifestRaw?.parts) {
        for (let p = 0; p < manifestRaw.parts; p++) {
          const partTtl = Number(await redisCmd(url, token, ["TTL", `${docKey}:part:${p}`]));
          if (partTtl < 604_700 || partTtl > 604_800) ttlValid = false;
        }
      }

      const shaOk = actualSha === expectedSha;
      const ok = shaOk && ttlValid;
      if (!ok) allPassed = false;

      console.log(
        `[${ok ? "PASS" : "FAIL"}] ${c.name} | chars=${loaded.char_count} | parts=${partCount} | shaMatch=${shaOk} | ttl=${ttlBase}s (~7d) | ${Date.now() - t0}ms`
      );
    }
  } finally {
    for (const c of cases) {
      await redis.deleteSessionMeta(c.sessionId);
    }
    await redisCmd(url, token, ["DEL", "burst:docs:127.0.0.1"]);
    console.log("Cleaned up all stress_ sessions and keys.");
  }

  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error("Stress test failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
