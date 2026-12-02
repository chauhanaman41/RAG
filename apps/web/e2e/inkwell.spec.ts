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

test("Inkwell interactive flow + PDF upload + WCAG 2.1 AA audit", async ({ page }, testInfo) => {
  await page.goto("/");

  // 1. CI-gated privacy banner renders on first visit
  const privacyRegion = page.getByRole("region", { name: /privacy and data handling notice/i });
  await expect(privacyRegion).toBeVisible();
  await expect(privacyRegion).toContainText(/Vercel Hobby/i);
  if (testInfo.project.name === "chromium-desktop") {
    await page.screenshot({
      path: path.resolve(__dirname, "../../../docs/screenshots/01-main-workspace.png"),
      fullPage: true
    });
  }
  await page.getByRole("button", { name: /dismiss privacy notice/i }).click();
  await expect(privacyRegion).toBeHidden();

  // 2. Upload a real PDF via file input
  const pdfBytes = buildMinimalPdfBuffer(
    "Author: Wilbert O. Galitz. User interface design improves clarity and speed."
  );
  await page.locator('input[type="file"]').setInputFiles({
    name: "galitz-sample.pdf",
    mimeType: "application/pdf",
    buffer: pdfBytes
  });
  await expect(page.getByText(/Indexed \d+ chunks/i)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("galitz-sample.pdf")).toBeVisible();

  // 3. Query uploaded PDF & check Sources + Answer region
  await page.getByRole("textbox", { name: "Question" }).fill("What is the author name in galitz-sample?");
  await page.getByRole("button", { name: /^ask$/i }).click();
  await expect(page.getByRole("region", { name: /^answer$/i })).toContainText(/Galitz/i, { timeout: 25_000 });
  await expect(page.getByRole("region", { name: /retrieved sources/i })).toContainText(/galitz-sample\.pdf/i);

  // 4. Switch to Expert View & inspect Chunk Inspector + System Status
  await page.getByRole("button", { name: /simple view/i }).click();
  if (testInfo.project.name === "chromium-desktop") {
    await page.screenshot({
      path: path.resolve(__dirname, "../../../docs/screenshots/02-answer-citations.png"),
      fullPage: true
    });
  }
  await page.getByRole("tab", { name: /chunk inspector/i }).click();
  await expect(page.getByPlaceholder(/test retrieval query/i)).toBeVisible();
  await page.getByRole("tab", { name: /system status/i }).click();
  await expect(page.getByRole("button", { name: /refresh status/i })).toBeVisible();

  // 5. No horizontal overflow even on 360px mobile viewport
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);

  // 6. WCAG 2.1 AA axe-core audit: 0 critical/serious violations
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  const severe = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(severe).toEqual([]);

  // 7. Delete my data resets notebook cleanly
  await page.getByRole("button", { name: /delete my data/i }).click();
  await expect(page.getByText(/No documents attached/i)).toBeVisible();
});
