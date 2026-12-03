import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

function buildMinimalPdfBuffer(lineText: string | null): Buffer {
  const stream =
    lineText !== null
      ? `BT\n/F1 12 Tf\n72 720 Td\n(${lineText.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")}) Tj\nET\n`
      : "q\n10 10 100 100 re\nS\nQ\n";
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += o;
  }
  const xrefStart = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

function buildEncryptedPdfBuffer(): Buffer {
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
    "4 0 obj\n<< /Filter /Standard /V 1 /R 2 /Length 40 /O <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> /U <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> /P -4 >>\nendobj\n"
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += o;
  }
  const xrefStart = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 0000 n \n`;
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<AABB> <CCDD>] >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

const BIG_DATA_PDF = path.resolve(__dirname, "../../../testdata/big_data_analytics_syllabus_deepdive_qa.pdf");
const UNIT_6_PDF = path.resolve(__dirname, "../../../testdata/Unit 6 and 7.pdf");

test("Milestone 7: clean UI, scanned PDF rejection, dedup, persistence, cited answer, refusal, 360px overflow & WCAG", async ({
  page
}, testInfo) => {
  test.setTimeout(60_000);
  await page.goto("/");

  // 1. Privacy notice on first load & absence of removed M6 UI controls
  const privacyDialog = page.getByRole("dialog", { name: /privacy/i });
  await expect(privacyDialog).toBeVisible();
  if (testInfo.project.name === "chromium-desktop") {
    await page.screenshot({
      path: path.resolve(__dirname, "../../../docs/screenshots/01-main-workspace.png"),
      fullPage: true
    });
  }
  await page.getByRole("button", { name: /dismiss privacy notice/i }).click();
  await expect(privacyDialog).toBeHidden();

  for (const removedLabel of ["Expert", "Private (Groq ZDR)", "Overview", "Chat (4-turn)"]) {
    await expect(page.getByRole("button", { name: removedLabel, exact: true })).toHaveCount(0);
  }

  const isMobile = testInfo.project.name === "chromium-mobile";
  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }

  // Verify upload area & workspace character capacity meter
  await expect(page.getByText(/Drop PDF, DOCX, MD, TXT/i)).toBeVisible();
  await expect(page.getByRole("progressbar", { name: /workspace character capacity/i })).toBeVisible();

  // 2. Scanned PDF rejection (real Unit 6 and 7.pdf locally, or no-text vector PDF in CI)
  if (fs.existsSync(UNIT_6_PDF)) {
    await page.locator('input[type="file"]').setInputFiles(UNIT_6_PDF);
  } else {
    await page.locator('input[type="file"]').setInputFiles({
      name: "scanned-vector-only.pdf",
      mimeType: "application/pdf",
      buffer: buildMinimalPdfBuffer(null)
    });
  }
  await expect(page.getByText(/This PDF appears to be scanned images; text-based PDFs only/i)).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText("Workspace Docs (0)")).toBeVisible();

  // 3. Upload text-based Big Data PDF (or synthetic fallback in CI without testdata PDFs)
  const hasBigDataPdf = fs.existsSync(BIG_DATA_PDF);
  const expectedTitle = hasBigDataPdf ? "big_data_analytics_syllabus_deepdive_qa" : "galitz-sample";
  if (hasBigDataPdf) {
    await page.locator('input[type="file"]').setInputFiles(BIG_DATA_PDF);
  } else {
    await page.locator('input[type="file"]').setInputFiles({
      name: "galitz-sample.pdf",
      mimeType: "application/pdf",
      buffer: buildMinimalPdfBuffer(
        "Author: Wilbert O. Galitz. User interface design improves clarity and speed."
      )
    });
  }

  await expect(page.getByText(/Uploaded "/i)).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('input[type="file"]')).toBeEnabled();
  await expect(page.getByText(expectedTitle).first()).toBeVisible();
  if (hasBigDataPdf) {
    await expect(page.getByText(/11 pages/i).first()).toBeVisible();
    await expect(page.getByText(/35,799\s*\/\s*300,000 ch/i)).toBeVisible();
  }

  // 4. Duplicate upload notice
  if (hasBigDataPdf) {
    await page.locator('input[type="file"]').setInputFiles(BIG_DATA_PDF);
  } else {
    await page.locator('input[type="file"]').setInputFiles({
      name: "galitz-sample.pdf",
      mimeType: "application/pdf",
      buffer: buildMinimalPdfBuffer(
        "Author: Wilbert O. Galitz. User interface design improves clarity and speed."
      )
    });
  }
  await expect(page.getByText(/Already uploaded/i)).toBeVisible({ timeout: 15_000 });

  // 5. Refresh persistence across page reload
  await page.reload({ waitUntil: "networkidle" });
  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }
  await expect(page.getByText("Workspace Docs (1)")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(expectedTitle).first()).toBeVisible();

  // 6. Metadata question (0 LLM calls)
  if (isMobile) {
    await page.getByRole("button", { name: /^Notebook$/i }).click();
  }
  const askInput = page.getByRole("textbox", { name: "Question" });
  const answerRegion = page.getByRole("region", { name: /^answer$/i });

  await askInput.fill("How many pages is this document?");
  await page.getByRole("button", { name: /^ask$/i }).click();
  await expect(answerRegion).toBeVisible({ timeout: 25_000 });
  if (hasBigDataPdf) {
    await expect(answerRegion).toContainText(/11 pages/i, { timeout: 15_000 });
  } else {
    await expect(answerRegion).toContainText(/1 page/i, { timeout: 15_000 });
  }

  // 7. Grounded question with clickable page citation + out-of-scope refusal
  if (hasBigDataPdf) {
    await askInput.fill("What does the document say about watermarks?");
    await page.getByRole("button", { name: /^ask$/i }).click();
    await expect(answerRegion).not.toContainText(/11 pages and/i, { timeout: 15_000 });
    await expect(answerRegion).toContainText(/watermark/i, { timeout: 30_000 });
    await expect(answerRegion).toContainText(expectedTitle, { timeout: 15_000 });
    await expect(answerRegion).toContainText(/p\.\s*\d+/i, { timeout: 15_000 });

    if (isMobile) {
      await page.getByRole("button", { name: /^Sources/i }).click();
    }
    await expect(page.getByRole("region", { name: /retrieved sources/i })).toContainText(expectedTitle);

    if (isMobile) {
      await page.getByRole("button", { name: /^Notebook$/i }).click();
    }
    await askInput.fill("What is the capital city of Mars in the year 2099?");
    await page.getByRole("button", { name: /^ask$/i }).click();
    await expect(answerRegion).toContainText(/This isn't covered in your uploaded documents\./i, {
      timeout: 30_000
    });
    if (isMobile) {
      await page.getByRole("button", { name: /^Sources/i }).click();
    }
    await expect(page.getByRole("heading", { name: "Sources (0)" })).toBeVisible();
  }

  // 8. Zero horizontal overflow (including 360px mobile) & WCAG 2.1 AA audit
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);

  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  const severe = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(severe).toEqual([]);

  // 9. Cleanup test session cleanly
  await page.getByRole("button", { name: /settings and data controls/i }).click();
  await page.getByRole("button", { name: /delete my data/i }).click();
  await page.getByRole("button", { name: /yes, erase everything/i }).click();
  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }
  await expect(page.getByText("Workspace Docs (0)")).toBeVisible({ timeout: 15_000 });
});

test("W7: browser DOCX, MD, TXT, corrupt PDF/DOCX error paths, and section citation labels", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-desktop") {
    test.skip();
    return;
  }
  test.setTimeout(60_000);
  await page.goto("/");
  await page.getByRole("button", { name: /dismiss privacy notice/i }).click();

  const fileInput = page.locator('input[type="file"]');

  // 1. Corrupt PDF shows clear error, 0 docs added
  await fileInput.setInputFiles({
    name: "corrupt-file.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("not-a-valid-pdf-stream")
  });
  await expect(page.getByText(/Could not read PDF "corrupt-file\.pdf": the file appears corrupted or invalid\./i)).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText("Workspace Docs (0)")).toBeVisible();

  // 1b. Real encrypted/password-protected PDF shows clear password error, 0 docs added
  await fileInput.setInputFiles({
    name: "encrypted.pdf",
    mimeType: "application/pdf",
    buffer: buildEncryptedPdfBuffer()
  });
  await expect(page.getByText(/"encrypted\.pdf" is password-protected/i)).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText("Workspace Docs (0)")).toBeVisible();

  // 2. Corrupt DOCX shows clear error, 0 docs added
  await fileInput.setInputFiles({
    name: "corrupt-file.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    buffer: Buffer.from("not-a-valid-docx-zip")
  });
  await expect(page.getByText(/Could not read DOCX "corrupt-file\.docx": the file appears corrupted or invalid\./i)).toBeVisible({
    timeout: 15_000
  });
  await expect(page.getByText("Workspace Docs (0)")).toBeVisible();

  // 3. Real DOCX fixture (6,378 chars -> multiple virtual sections)
  await fileInput.setInputFiles(path.resolve(__dirname, "../../../tests/fixtures/sample.docx"));
  await expect(page.getByText(/Uploaded "sample"/i)).toBeVisible({ timeout: 20_000 });

  // 4. Real MD and TXT files
  await fileInput.setInputFiles({
    name: "guide.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Title\n\nFirst markdown paragraph.\n\nSecond paragraph with 85% coverage.")
  });
  await expect(page.getByText(/Uploaded "guide"/i)).toBeVisible({ timeout: 15_000 });

  await fileInput.setInputFiles({
    name: "plain.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Plain text paragraph one.\n\nPlain text paragraph two.")
  });
  await expect(page.getByText(/Uploaded "plain"/i)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Workspace Docs (3)")).toBeVisible();

  // 5. Verify section N citation label in UI for non-PDF document (mocked /api/query SSE response)
  await page.route("**/api/query", async (route) => {
    const events = [
      { type: "router", llm_provider: "gemini", llm_model: "gemini-2.5-flash" },
      {
        type: "sources",
        sources: [
          {
            index: 1,
            chunk_id: "doc_sample::p2",
            doc_id: "doc_sample",
            doc_title: "sample",
            text: "Special token DOCX_SEC_TWELVE metric is 42.5 Mbps.",
            heading_path: ["Section 2"],
            page: 2,
            is_paginated: false,
            bbox: null,
            highlight_start: 0,
            highlight_end: 30,
            why: "sample, section 2"
          }
        ]
      },
      { type: "answer.delta", delta: "Bandwidth measured 42.5 Mbps [1]." },
      {
        type: "done",
        answerable: "yes",
        confidence: 1,
        llm_calls_used: 1,
        actual_cost_usd: 0,
        shadow_cost_usd: 0,
        cache_hit: false,
        total_ms: 42
      }
    ];
    const body = events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
      body
    });
  });

  await page.getByRole("textbox", { name: "Question" }).fill("What is the DOCX bandwidth metric?");
  await page.getByRole("button", { name: /^ask$/i }).click();
  const answerRegion = page.getByRole("region", { name: /^answer$/i });
  await expect(answerRegion).toContainText("sample (section 2)", { timeout: 15_000 });
  await expect(page.getByRole("region", { name: /retrieved sources/i })).toContainText("section 2");

  // 6. Per-document UI delete removes only that document, persists across reload, and invalidates cached answers
  await page.unroute("**/api/query");
  await page.locator("li", { hasText: "guide" }).getByRole("button", { name: /^delete$/i }).click();
  await expect(page.getByText("Workspace Docs (2)")).toBeVisible({ timeout: 15_000 });
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByText("Workspace Docs (2)")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("textbox", { name: "Question" }).fill("List the uploaded documents");
  await page.getByRole("button", { name: /^ask$/i }).click();
  await expect(answerRegion).toContainText("sample", { timeout: 15_000 });
  await expect(answerRegion).not.toContainText("guide");

  // Cleanup
  await page.getByRole("button", { name: /settings and data controls/i }).click();
  await page.getByRole("button", { name: /delete my data/i }).click();
  await page.getByRole("button", { name: /yes, erase everything/i }).click();
  await expect(page.getByText("Workspace Docs (0)")).toBeVisible({ timeout: 15_000 });
});

test("W11: renders table, bar, line, and flow visuals cleanly with 0 overflow at 360px and 0 Axe violations", async ({
  page
}, testInfo) => {
  test.setTimeout(60_000);
  const isMobile = testInfo.project.name === "chromium-mobile";
  await page.goto("/");
  await page.getByRole("button", { name: /dismiss privacy notice/i }).click();

  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }
  // Upload a tiny text doc so workspace is non-empty
  await page.locator('input[type="file"]').setInputFiles({
    name: "metrics.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Q1: 45 ms, Q2: 30 ms, Node A: 120, Node B: 240, Hive VARCHAR 65355.")
  });
  await expect(page.getByText(/Uploaded "metrics"/i)).toBeVisible({ timeout: 15_000 });
  if (isMobile) {
    await page.getByRole("button", { name: /^Notebook$/i }).click();
  }

  const visuals = [
    {
      type: "table",
      title: "Engine Limits",
      headers: ["Engine", "Max Len"],
      rows: [["Hive VARCHAR", 65355], ["Pig", 100]]
    },
    {
      type: "bar",
      title: "Cluster Throughput",
      unit: "MB/s",
      items: [{ label: "Node A", value: 120 }, { label: "Node B", value: 240 }]
    },
    {
      type: "line",
      title: "Latency Trend",
      unit: "ms",
      items: [{ label: "Q1", value: 45 }, { label: "Q2", value: 30 }]
    },
    {
      type: "flow",
      title: "Pipeline Flow",
      nodes: [{ id: "map", label: "Map" }, { id: "red", label: "Reduce" }],
      edges: [{ from: "map", to: "red", label: "shuffle" }]
    }
  ] as const;

  let callIdx = 0;
  await page.route("**/api/query", async (route) => {
    const viz = visuals[callIdx % visuals.length]!;
    callIdx += 1;
    const events = [
      { type: "router", llm_provider: "gemini", llm_model: "gemini-2.5-flash" },
      {
        type: "sources",
        sources: [
          {
            index: 1,
            chunk_id: "doc_m::p1",
            doc_id: "doc_m",
            doc_title: "metrics",
            text: "Q1: 45 ms, Q2: 30 ms, Node A: 120, Node B: 240, Hive VARCHAR 65355.",
            heading_path: ["Section 1"],
            page: 1,
            is_paginated: false,
            bbox: null,
            highlight_start: 0,
            highlight_end: 20,
            why: "metrics, section 1"
          }
        ]
      },
      { type: "answer.delta", delta: `Rendered ${viz.type} visual [1].` },
      { type: "viz", viz, grounded: true },
      {
        type: "done",
        answerable: "yes",
        confidence: 1,
        llm_calls_used: 1,
        actual_cost_usd: 0,
        shadow_cost_usd: 0,
        cache_hit: false,
        total_ms: 25
      }
    ];
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
      body: events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("")
    });
  });

  const askInput = page.getByRole("textbox", { name: "Question" });
  const answerRegion = page.getByRole("region", { name: /^answer$/i });

  for (const v of visuals) {
    await askInput.fill(`Show ${v.type}`);
    await page.getByRole("button", { name: /^ask$/i }).click();
    await expect(answerRegion).toContainText(v.title, { timeout: 15_000 });
  }

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);

  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious")).toEqual([]);

  await page.unroute("**/api/query");
  await page.getByRole("button", { name: /settings and data controls/i }).click();
  await page.getByRole("button", { name: /delete my data/i }).click();
  await page.getByRole("button", { name: /yes, erase everything/i }).click();
});
