import path from "node:path";
import { describe, expect, it } from "vitest";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { stripFileExtension } from "@inkwell/core";
import { ProviderRouter, runUnifiedIngest } from "@inkwell/providers";
import { extractPdfFromDocument, type PdfDocumentProxyLike } from "@/lib/file-parser";

function buildMultiPagePdf(pagesLines: Array<Array<{ text: string; y: number }>>, metaTitle?: string): Uint8Array {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const objs: string[] = [];

  const pageObjStart = 3;
  const kidsRefs: string[] = [];
  const pageEntries: string[] = [];
  const streamEntries: string[] = [];
  const fontObjNum = pageObjStart + pagesLines.length * 2;
  const infoObjNum = metaTitle ? fontObjNum + 1 : null;

  pagesLines.forEach((lines, idx) => {
    const pageObjNum = pageObjStart + idx * 2;
    const contentObjNum = pageObjNum + 1;
    kidsRefs.push(`${pageObjNum} 0 R`);
    pageEntries.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjNum} 0 R /Resources << /Font << /F1 ${fontObjNum} 0 R >> >> >>\nendobj\n`
    );
    const ops = lines
      .map((l) => `BT\n/F1 12 Tf\n1 0 0 1 72 ${l.y} Tm\n(${esc(l.text)}) Tj\nET`)
      .join("\n");
    streamEntries.push(
      `${contentObjNum} 0 obj\n<< /Length ${Buffer.byteLength(ops, "utf8")} >>\nstream\n${ops}\nendstream\nendobj\n`
    );
  });

  objs.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objs.push(`2 0 obj\n<< /Type /Pages /Kids [${kidsRefs.join(" ")}] /Count ${pagesLines.length} >>\nendobj\n`);
  for (let i = 0; i < pagesLines.length; i++) {
    objs.push(pageEntries[i]!);
    objs.push(streamEntries[i]!);
  }
  objs.push(`${fontObjNum} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);
  if (metaTitle && infoObjNum) {
    objs.push(`${infoObjNum} 0 obj\n<< /Title (${esc(metaTitle)}) >>\nendobj\n`);
  }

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
  const infoRef = infoObjNum ? ` /Info ${infoObjNum} 0 R` : "";
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${infoRef} >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, "utf8"));
}

describe("PDF extraction, line grouping, filename titles, and metadata persistence", () => {
  it("groups lines by y-coordinate, preserves code/symbol rows, strips only file extension for title, and persists per-page map", async () => {
    const pdfBytes = buildMultiPagePdf(
      [
        [
          { text: "Watermark rules in streaming joins", y: 720 },
          { text: "SELECT explode(items) FROM logs -- SQL comment ~~~|||", y: 700 }
        ],
        [{ text: "Hive VARCHAR max is 65535 characters.", y: 720 }]
      ],
      "Ignored PDF Internal Metadata Title"
    );

    const doc = await pdfjs.getDocument({
      data: pdfBytes,
      isEvalSupported: false,
      cMapUrl: path.resolve(process.cwd(), "node_modules/pdfjs-dist/cmaps") + "/",
      cMapPacked: true,
      standardFontDataUrl: path.resolve(process.cwd(), "node_modules/pdfjs-dist/standard_fonts") + "/"
    }).promise;

    const extracted = await extractPdfFromDocument(
      doc as unknown as PdfDocumentProxyLike,
      "-Ms4Z8jeH1Z5vmpXWfI.pdf"
    );

    expect(extracted.title).toBe("-Ms4Z8jeH1Z5vmpXWfI");
    expect(stripFileExtension("Unit 6 and 7.pdf")).toBe("Unit 6 and 7");
    expect(extracted.pageCount).toBe(2);
    expect(extracted.charCount).toBe(extracted.text.length);
    expect(extracted.rawTextItemCount).toBeGreaterThanOrEqual(3);
    expect(extracted.pages?.length).toBe(2);
    expect(extracted.pages?.[0]?.text).toContain("Watermark rules in streaming joins\nSELECT explode(items) FROM logs -- SQL comment ~~~|||");
    expect(extracted.pages?.[1]?.text).toContain("Hive VARCHAR max is 65535 characters.");

    const router = new ProviderRouter();
    const res = await runUnifiedIngest({
      router,
      sessionId: "sess_pdf_meta",
      ip: "127.0.0.1",
      input: {
        title: extracted.title,
        workspace_id: "default",
        text: extracted.text,
        page_count: extracted.pageCount,
        pages: extracted.pagesMap,
        source_type: "pdf"
      }
    });

    expect(res.ok).toBe(true);
    const session = await router.state.getSessionMeta("sess_pdf_meta");
    expect(session?.documents[0]?.title).toBe("-Ms4Z8jeH1Z5vmpXWfI");
    expect(session?.documents[0]?.page_count).toBe(2);
    expect(session?.documents[0]?.char_count).toBe(extracted.charCount);

    const stored = await router.state.getDocumentContent("sess_pdf_meta", res.document!.id);
    expect(stored?.pages["1"]).toContain("SELECT explode(items)");
    expect(stored?.pages["2"]).toContain("65535");
  });

  it("reports rawTextItemCount === 0 on PDFs with vector/image-only pages", async () => {
    const emptyPdfBytes = buildMultiPagePdf([[]]);
    const doc = await pdfjs.getDocument({ data: emptyPdfBytes, isEvalSupported: false }).promise;
    const extracted = await extractPdfFromDocument(
      doc as unknown as PdfDocumentProxyLike,
      "Unit 6 and 7.pdf"
    );
    expect(extracted.title).toBe("Unit 6 and 7");
    expect(extracted.pageCount).toBe(1);
    expect(extracted.charCount).toBe(0);
    expect(extracted.rawTextItemCount).toBe(0);
    expect(extracted.pages).toEqual([]);
  });
});
