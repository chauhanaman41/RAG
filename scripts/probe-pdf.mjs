import fs from "node:fs";
import path from "node:path";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractPdfFromDocument } from "../apps/web/src/lib/file-parser.ts";

async function probeUpdated(filePath) {
  const bytes = new Uint8Array(fs.readFileSync(filePath));
  const doc = await pdfjs.getDocument({
    data: bytes,
    isEvalSupported: false,
    cMapUrl: path.resolve(process.cwd(), "node_modules/pdfjs-dist/cmaps") + "/",
    cMapPacked: true,
    standardFontDataUrl: path.resolve(process.cwd(), "node_modules/pdfjs-dist/standard_fonts") + "/"
  }).promise;

  const res = await extractPdfFromDocument(doc, path.basename(filePath));
  console.log(`\n=== POST-FIX PROBE: ${path.basename(filePath)} ===`);
  console.log(
    JSON.stringify({
      title: res.title,
      pageCount: res.pageCount,
      charCount: res.charCount,
      rawTextItemCount: res.rawTextItemCount,
      extractedPageCount: res.pages?.length ?? 0
    })
  );
  for (const p of res.pages ?? []) {
    const dumpPages = (process.env.PROBE_FULL_PAGES || "").split(",").filter(Boolean).map(Number);
    if (dumpPages.includes(p.page)) {
      console.log(`  --- FULL PAGE ${p.page} ---\n${p.text}\n  --- END PAGE ${p.page} ---`);
    } else {
      console.log(`  Page ${p.page}: chars=${p.text.length} preview=${JSON.stringify(p.text.slice(0, 180))}`);
    }
  }
  if ((res.pages?.length ?? 0) === 0) {
    console.log("  [RESULT] 0 extractable text items across all pages -> triggers scanned PDF error.");
  }
}

async function main() {
  const testDir = path.resolve(process.cwd(), "testdata");
  const files = fs.readdirSync(testDir).filter((f) => f.toLowerCase().endsWith(".pdf"));
  for (const f of files) {
    await probeUpdated(path.join(testDir, f));
  }
}

main().catch((err) => {
  console.error("POST-FIX PROBE FAILED:", err);
  process.exit(1);
});
