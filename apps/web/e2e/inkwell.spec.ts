import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

function buildMinimalPdfBuffer(lineText: string): Buffer {
  const esc = lineText.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${esc}) Tj\nET\n`;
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

const BIG_DATA_PDF = path.resolve(__dirname, "../../../testdata/big_data_analytics_syllabus_deepdive_qa.pdf");
const UNIT_6_PDF = path.resolve(__dirname, "../../../testdata/Unit 6 and 7.pdf");

test("Milestone 3-4: PDF ingest (scanned negative + Big Data persistence), metadata, cited answer, refusal & WCAG", async ({
  page
}, testInfo) => {
  test.setTimeout(60_000);
  await page.goto("/");

  // 1. Privacy notice on first load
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

  const isMobile = testInfo.project.name === "chromium-mobile";
  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }

  // 2. Negative test with scanned/vector-outlined Unit 6 and 7.pdf (if present on disk)
  if (fs.existsSync(UNIT_6_PDF)) {
    await page.locator('input[type="file"]').setInputFiles(UNIT_6_PDF);
    await expect(page.getByText(/This PDF appears to be scanned images; text-based PDFs only/i)).toBeVisible({
      timeout: 15_000
    });
    await expect(page.getByText("Workspace Docs (0)")).toBeVisible();
  }

  // 3. Upload Big Data PDF (or fallback synthetic PDF in CI)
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
  }

  // 4. Re-uploading identical content surfaces visible "Already uploaded" deduplication notice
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

  // 5. Refresh page and confirm the document persists in Redis & Workspace Docs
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

  // 7. Grounded question with page citation + out-of-scope refusal on Big Data PDF
  if (hasBigDataPdf) {
    await askInput.fill("What does the document say about watermarks?");
    await page.getByRole("button", { name: /^ask$/i }).click();
    await expect(answerRegion).not.toContainText(/11 pages and/i, { timeout: 15_000 });
    await expect(answerRegion).toContainText(/watermark/i, { timeout: 30_000 });
    await expect(answerRegion).toContainText(expectedTitle, { timeout: 15_000 });
    await expect(answerRegion).toContainText(/p\.\s*\d+|page\s+\d+/i, { timeout: 15_000 });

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
  } else {
    if (isMobile) {
      await page.getByRole("button", { name: /^Sources/i }).click();
    }
    await expect(page.getByRole("region", { name: /retrieved sources/i })).toContainText(expectedTitle);
  }

  // 7. Zero horizontal overflow & WCAG 2.1 AA audit
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);

  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  const severe = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(severe).toEqual([]);

  // 8. Cleanup test session cleanly
  await page.getByRole("button", { name: /settings and data controls/i }).click();
  await page.getByRole("button", { name: /delete my data/i }).click();
  await page.getByRole("button", { name: /yes, erase everything/i }).click();
  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }
  await expect(page.getByText("Workspace Docs (0)")).toBeVisible({ timeout: 15_000 });
});
