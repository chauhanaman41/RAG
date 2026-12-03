import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { cleanExtractedText, stripFileExtension } from "@inkwell/core";
import {
  MemoryStateStore,
  ProviderRouter,
  runQueryPipeline,
  runUnifiedIngest
} from "@inkwell/providers";
import {
  extractPdfFromDocument,
  type PdfDocumentProxyLike
} from "../apps/web/src/lib/file-parser";

interface AcceptanceCase {
  file: string;
  question: string;
  must_include?: string[];
  expect_found: boolean;
}

interface ParsedLocalFile {
  title: string;
  text: string;
  pagesMap: Record<string, string>;
  pageCount: number | null;
  sourceType: "pdf" | "docx" | "md" | "txt";
  scannedPdf?: boolean;
}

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

async function parseLocalFile(filePath: string): Promise<ParsedLocalFile> {
  const name = path.basename(filePath);
  const title = stripFileExtension(name);
  const lower = name.toLowerCase();

  if (lower.endsWith(".pdf")) {
    const req = createRequire(path.resolve(process.cwd(), "apps/web/package.json"));
    const pdfjs = await import(pathToFileURL(req.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href);
    const data = new Uint8Array(fs.readFileSync(filePath));
    const pdfDoc = await pdfjs.getDocument({
      data,
      useWorkerFetch: false,
      isEvalSupported: false,
      disableFontFace: true
    }).promise;
    const parsed = await extractPdfFromDocument(pdfDoc as unknown as PdfDocumentProxyLike, name);
    const scannedPdf = (parsed.rawTextItemCount ?? 0) === 0 || !parsed.text.trim();
    return {
      title,
      text: parsed.text,
      pagesMap: parsed.pagesMap,
      pageCount: parsed.pageCount,
      sourceType: "pdf",
      scannedPdf
    };
  }

  if (lower.endsWith(".docx")) {
    const req = createRequire(path.resolve(process.cwd(), "apps/web/package.json"));
    const mammoth = (await import(pathToFileURL(req.resolve("mammoth")).href)) as {
      extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }>;
    };
    const res = await mammoth.extractRawText({ buffer: fs.readFileSync(filePath) });
    const text = cleanExtractedText(res.value);
    return {
      title,
      text,
      pagesMap: text ? { "1": text } : {},
      pageCount: null,
      sourceType: "docx"
    };
  }

  const text = cleanExtractedText(fs.readFileSync(filePath, "utf8"));
  return {
    title,
    text,
    pagesMap: text ? { "1": text } : {},
    pageCount: null,
    sourceType: lower.endsWith(".md") ? "md" : "txt"
  };
}

function resolveTestFile(specPath: string): string {
  if (fs.existsSync(specPath)) return specPath;
  const underTestdata = path.resolve(process.cwd(), "testdata", specPath);
  if (fs.existsSync(underTestdata)) return underTestdata;
  return path.resolve(process.cwd(), specPath);
}

async function runCase(
  router: ProviderRouter,
  sessionId: string,
  c: AcceptanceCase
): Promise<{
  passed: boolean;
  reason: string;
  answer: string;
  citations: Array<{ index: number; doc: string; page: number | null }>;
  provider: string;
  model: string;
  answerable: string;
}> {
  let provider = "";
  let model = "";
  let answer = "";
  let answerable = "";
  let errorMsg = "";
  let citations: Array<{ index: number; doc: string; page: number | null }> = [];

  for await (const ev of runQueryPipeline({
    router,
    sessionId,
    ip: "127.0.0.1",
    countryCode: "US",
    request: {
      q: c.question,
      workspace: "default",
      pinned_doc_ids: []
    }
  })) {
    if (ev.type === "router") {
      provider = ev.llm_provider;
      model = ev.llm_model;
    } else if (ev.type === "sources") {
      citations = ev.sources.map((s) => ({ index: s.index, doc: s.doc_title, page: s.page ?? null }));
    } else if (ev.type === "answer.delta") {
      answer += ev.delta;
    } else if (ev.type === "done") {
      answerable = ev.answerable;
    } else if (ev.type === "error") {
      errorMsg = `${ev.code}: ${ev.message}`;
    }
  }

  if (errorMsg) {
    return {
      passed: false,
      reason: errorMsg,
      answer,
      citations,
      provider,
      model,
      answerable: answerable || "error"
    };
  }

  const isNotFound = answerable === "no" || answer.includes("This isn't covered in your uploaded documents.");
  const foundMatches = c.expect_found ? !isNotFound && citations.length > 0 : isNotFound && citations.length === 0;
  const missingTerms = (c.must_include ?? []).filter(
    (term) => !answer.toLowerCase().includes(term.toLowerCase())
  );
  const passed = foundMatches && missingTerms.length === 0;
  const reason = passed
    ? "OK"
    : !foundMatches
      ? `Expected found=${c.expect_found}, got answerable=${answerable}, citations=${citations.length}`
      : `Missing required substrings: ${missingTerms.join(", ")}`;

  return { passed, reason, answer, citations, provider, model, answerable };
}

async function runCustomAcceptanceJson(): Promise<{ total: number; passed: number; failed: number }> {
  const jsonPath = path.resolve(process.cwd(), "testdata/acceptance.json");
  if (!fs.existsSync(jsonPath)) {
    console.log("Custom acceptance.json: missing (testdata/acceptance.json not found). Continuing with PDF checks.\n");
    return { total: 0, passed: 0, failed: 0 };
  }
  const raw = fs.readFileSync(jsonPath, "utf8").trim();
  if (!raw) {
    console.log("Custom acceptance.json: file exists but is empty (0 bytes). Continuing with PDF checks.\n");
    return { total: 0, passed: 0, failed: 0 };
  }

  let cases: AcceptanceCase[];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      console.log("Custom acceptance.json: root value is not a JSON array. Continuing with PDF checks.\n");
      return { total: 0, passed: 0, failed: 0 };
    }
    cases = parsed as AcceptanceCase[];
  } catch (err) {
    console.log(
      `Custom acceptance.json: invalid JSON (${err instanceof Error ? err.message : String(err)}). Continuing.\n`
    );
    return { total: 0, passed: 0, failed: 0 };
  }

  let passed = 0;
  let failed = 0;
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    if (c.expect_found && (!c.must_include || c.must_include.length === 0)) {
      console.log(
        `[FAIL] WEAK TEST Case ${i + 1} (${c.file}): expect_found=true requires non-empty must_include.`
      );
      failed++;
      continue;
    }
    const fullPath = resolveTestFile(c.file);
    if (!fs.existsSync(fullPath)) {
      console.log(`[FAIL] Case ${i + 1}: File missing (${c.file})`);
      failed++;
      continue;
    }

    const parsed = await parseLocalFile(fullPath);
    if (parsed.scannedPdf) {
      const okScanned = !c.expect_found;
      console.log(
        `[${okScanned ? "PASS" : "FAIL"}] Case ${i + 1} (${path.basename(fullPath)}): Scanned PDF rejected cleanly ("This PDF appears to be scanned images; text-based PDFs only.")`
      );
      if (okScanned) passed++;
      else failed++;
      continue;
    }

    const router = new ProviderRouter({ state: new MemoryStateStore() });
    const sessionId = `accept_custom_${i}`;
    await runUnifiedIngest({
      router,
      sessionId,
      ip: "127.0.0.1",
      input: {
        title: path.basename(fullPath),
        workspace_id: "default",
        text: parsed.text,
        page_count: parsed.pageCount,
        pages: parsed.pagesMap,
        source_type: parsed.sourceType
      }
    });

    const res = await runCase(router, sessionId, c);
    console.log(`[${res.passed ? "PASS" : "FAIL"}] Case ${i + 1} (${c.file}) — "${c.question}"`);
    console.log(`  Provider: ${res.provider}/${res.model} | Reason: ${res.reason}`);
    console.log(`  Citations: ${JSON.stringify(res.citations)}`);
    console.log(`  Answer: ${res.answer.replace(/\s+/g, " ").slice(0, 320)}`);
    if (res.passed) passed++;
    else failed++;
  }

  return { total: cases.length, passed, failed };
}

async function runPdfAcceptanceSuite(): Promise<{ total: number; passed: number; failed: number }> {
  let total = 0;
  let passed = 0;
  let failed = 0;

  // 1. Unit 6 and 7.pdf (expected negative scanned/vector-outlined test unless replaced)
  const unit6Path = path.resolve(process.cwd(), "testdata/Unit 6 and 7.pdf");
  if (fs.existsSync(unit6Path)) {
    total++;
    const parsed = await parseLocalFile(unit6Path);
    if (parsed.scannedPdf) {
      console.log(`[PASS] Unit 6 and 7.pdf (${parsed.pageCount} pages): Rejected cleanly as non-text scanned PDF.`);
      passed++;
    } else {
      console.log(`[INFO] Unit 6 and 7.pdf has extractable text (${parsed.text.length} chars, ${parsed.pageCount} pages). Running query...`);
      const router = new ProviderRouter({ state: new MemoryStateStore() });
      await runUnifiedIngest({
        router,
        sessionId: "accept_unit6",
        ip: "127.0.0.1",
        input: {
          title: "Unit 6 and 7.pdf",
          workspace_id: "default",
          text: parsed.text,
          page_count: parsed.pageCount,
          pages: parsed.pagesMap,
          source_type: "pdf"
        }
      });
      const res = await runCase(router, "accept_unit6", {
        file: "Unit 6 and 7.pdf",
        question: "How many pages is this document?",
        must_include: [String(parsed.pageCount ?? 1)],
        expect_found: true
      });
      console.log(`[${res.passed ? "PASS" : "FAIL"}] Unit 6 and 7.pdf metadata -> ${res.answer}`);
      if (res.passed) passed++;
      else failed++;
    }
  } else {
    console.log("testdata/Unit 6 and 7.pdf: not found on disk (skipped).");
  }

  // 2. Unit 6 and 7 (text).pdf (if present)
  const unit6TextPath = path.resolve(process.cwd(), "testdata/Unit 6 and 7 (text).pdf");
  if (fs.existsSync(unit6TextPath)) {
    const parsed = await parseLocalFile(unit6TextPath);
    total++;
    if (parsed.scannedPdf) {
      console.log("[FAIL] Unit 6 and 7 (text).pdf had no extractable text!");
      failed++;
    } else {
      const router = new ProviderRouter({ state: new MemoryStateStore() });
      await runUnifiedIngest({
        router,
        sessionId: "accept_unit6_text",
        ip: "127.0.0.1",
        input: {
          title: "Unit 6 and 7 (text).pdf",
          workspace_id: "default",
          text: parsed.text,
          page_count: parsed.pageCount,
          pages: parsed.pagesMap,
          source_type: "pdf"
        }
      });
      const res = await runCase(router, "accept_unit6_text", {
        file: "Unit 6 and 7 (text).pdf",
        question: "Summarize the main topics covered across this document with citations.",
        expect_found: true
      });
      console.log(`[${res.passed ? "PASS" : "FAIL"}] Unit 6 and 7 (text).pdf — citations=${JSON.stringify(res.citations)}`);
      console.log(`  Answer: ${res.answer.replace(/\s+/g, " ").slice(0, 320)}`);
      if (res.passed) passed++;
      else failed++;
    }
  } else {
    console.log("testdata/Unit 6 and 7 (text).pdf: not present on disk (skipped).");
  }

  // 3. Big Data Analytics PDF
  const bigDataPath = path.resolve(process.cwd(), "testdata/big_data_analytics_syllabus_deepdive_qa.pdf");
  if (fs.existsSync(bigDataPath)) {
    const parsed = await parseLocalFile(bigDataPath);
    const router = new ProviderRouter({ state: new MemoryStateStore() });
    const ing = await runUnifiedIngest({
      router,
      sessionId: "accept_bigdata",
      ip: "127.0.0.1",
      input: {
        title: "big_data_analytics_syllabus_deepdive_qa.pdf",
        workspace_id: "default",
        text: parsed.text,
        page_count: parsed.pageCount,
        pages: parsed.pagesMap,
        source_type: "pdf"
      }
    });
    console.log(
      `\nIngested big_data_analytics_syllabus_deepdive_qa.pdf: ok=${ing.ok}, pages=${ing.document?.page_count}, chars=${ing.document?.char_count}`
    );

    const builtinCases: AcceptanceCase[] = [
      {
        file: "big_data_analytics_syllabus_deepdive_qa.pdf",
        question: "How many pages is this document?",
        must_include: ["11", "35,799"],
        expect_found: true
      },
      {
        file: "big_data_analytics_syllabus_deepdive_qa.pdf",
        question: "What does the document say about watermarks?",
        must_include: ["watermark", "State Store"],
        expect_found: true
      },
      {
        file: "big_data_analytics_syllabus_deepdive_qa.pdf",
        question: "What does the document say about VARCHAR maximum length in Hive?",
        must_include: ["65355"],
        expect_found: true
      },
      {
        file: "big_data_analytics_syllabus_deepdive_qa.pdf",
        question: "What is the capital city of Mars in the year 2099?",
        must_include: ["This isn't covered in your uploaded documents."],
        expect_found: false
      }
    ];

    for (const c of builtinCases) {
      total++;
      const res = await runCase(router, "accept_bigdata", c);
      console.log(`[${res.passed ? "PASS" : "FAIL"}] Big Data Q: "${c.question}"`);
      console.log(`  Provider: ${res.provider}/${res.model} | Reason: ${res.reason}`);
      console.log(`  Citations: ${JSON.stringify(res.citations)}`);
      console.log(`  Answer: ${res.answer.replace(/\s+/g, " ").slice(0, 320)}`);
      if (res.passed) passed++;
      else failed++;
    }
  } else {
    console.log("testdata/big_data_analytics_syllabus_deepdive_qa.pdf: not found on disk (skipped).");
  }

  return { total, passed, failed };
}

async function main() {
  loadEnvSafe();
  console.log("=== Inkwell Acceptance Harness ===\n");
  const custom = await runCustomAcceptanceJson();
  const pdf = await runPdfAcceptanceSuite();

  const totalFailed = custom.failed + pdf.failed;
  const totalPassed = custom.passed + pdf.passed;
  const totalRun = custom.total + pdf.total;
  console.log(`\nSummary: ${totalPassed}/${totalRun} passed, ${totalFailed} failed.`);
  if (totalFailed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Acceptance run failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
