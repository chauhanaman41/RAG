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

test("Inkwell 3-pane UI, PDF upload, citations & WCAG 2.1 AA audit", async ({ page }, testInfo) => {
  await page.goto("/");

  // 1. CI-gated privacy modal renders on first visit
  const privacyDialog = page.getByRole("dialog", { name: /privacy/i });
  await expect(privacyDialog).toBeVisible();
  await expect(privacyDialog).toContainText(/Vercel Hobby/i);
  if (testInfo.project.name === "chromium-desktop") {
    await page.screenshot({
      path: path.resolve(__dirname, "../../../docs/screenshots/01-main-workspace.png"),
      fullPage: true
    });
  }
  await page.getByRole("button", { name: /dismiss privacy notice/i }).click();
  await expect(privacyDialog).toBeHidden();

  // 2. Switch to Files tab on mobile, then upload real PDF
  const isMobile = testInfo.project.name === "chromium-mobile";
  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }

  const pdfBytes = buildMinimalPdfBuffer(
    "Author: Wilbert O. Galitz. User interface design improves clarity and speed."
  );
  await page.locator('input[type="file"]').setInputFiles({
    name: "galitz-sample.pdf",
    mimeType: "application/pdf",
    buffer: pdfBytes
  });
  await expect(page.getByText(/Indexed \d+ chunks/i)).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText("galitz-sample.pdf").first()).toBeVisible();

  // 3. Query uploaded PDF on Notebook pane
  if (isMobile) {
    await page.getByRole("button", { name: /^Notebook$/i }).click();
  }
  await page.getByRole("textbox", { name: "Question" }).fill("What is the author name in galitz-sample?");
  await page.getByRole("button", { name: /^ask$/i }).click();
  await expect(page.getByRole("region", { name: /^answer$/i })).toContainText(/Galitz/i, { timeout: 25_000 });
  await expect(page.getByRole("region", { name: /^answer$/i })).not.toContainText("```viz");

  // 4. Verify Sources drawer displays document
  if (isMobile) {
    await page.getByRole("button", { name: /^Sources/i }).click();
  }
  await expect(page.getByRole("region", { name: /retrieved sources/i })).toContainText(/galitz-sample\.pdf/i);

  // 5. Switch to Expert View & inspect Chunk Inspector + Status
  await page.getByRole("button", { name: /^Expert$/i }).click();
  if (testInfo.project.name === "chromium-desktop") {
    await page.screenshot({
      path: path.resolve(__dirname, "../../../docs/screenshots/02-answer-citations.png"),
      fullPage: true
    });
  }
  await page.getByRole("tab", { name: /^Chunks$/i }).click();
  await expect(page.getByPlaceholder(/test retrieval query/i)).toBeVisible();
  await page.getByRole("tab", { name: /^Status$/i }).click();
  await expect(page.getByRole("button", { name: /refresh status/i })).toBeVisible();

  // 6. Zero horizontal overflow on desktop & 360px mobile
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);

  // 7. WCAG 2.1 AA axe-core audit: 0 critical/serious violations
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  const severe = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(severe).toEqual([]);

  // 8. Delete my data via Settings confirmation modal
  await page.getByRole("button", { name: /settings and data controls/i }).click();
  await page.getByRole("button", { name: /delete my data/i }).click();
  await page.getByRole("button", { name: /yes, erase everything/i }).click();
  if (isMobile) {
    await page.getByRole("button", { name: /^Files/i }).click();
  }
  await expect(page.getByText(/No documents attached/i)).toBeVisible();
});
