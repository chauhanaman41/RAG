import { cleanExtractedText, stripFileExtension, type ParsedBlock } from "@inkwell/core";

export interface ParsedPageText {
  page: number;
  text: string;
}

export interface ParsedFileResult {
  title: string;
  text: string;
  blocks?: ParsedBlock[];
  pages?: ParsedPageText[];
  pageCount: number | null;
  charCount: number;
  rawTextItemCount?: number;
}

export interface PdfTextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}

export interface PdfPageProxyLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: PdfTextItemLike[] }>;
}

export interface PdfDocumentProxyLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageProxyLike>;
}

interface PositionedItem {
  str: string;
  tx: number;
  ty: number;
  w: number;
  h: number;
}

/**
 * Groups pdfjs text items into horizontal visual lines sorted top-to-bottom,
 * left-to-right, preserving paragraph spacing and code/table line breaks.
 */
export function groupPdfItemsIntoLines(items: PdfTextItemLike[]): {
  rawPageText: string;
  nonEmptyCount: number;
  firstItem: PositionedItem | null;
} {
  const positioned: PositionedItem[] = [];
  for (const item of items) {
    if (typeof item.str !== "string" || !item.str.trim()) continue;
    const txArr = item.transform ?? [1, 0, 0, 12, 0, 0];
    positioned.push({
      str: item.str,
      tx: txArr[4] ?? 0,
      ty: txArr[5] ?? 0,
      w: item.width ?? 0,
      h: Math.max(6, Math.abs(txArr[3] || txArr[0] || item.height || 12))
    });
  }

  if (positioned.length === 0) {
    return { rawPageText: "", nonEmptyCount: 0, firstItem: null };
  }

  // Sort top-to-bottom (higher ty = higher on page), tie-break left-to-right
  const sorted = [...positioned].sort((a, b) => b.ty - a.ty || a.tx - b.tx);
  const rows: Array<{ anchorY: number; height: number; items: PositionedItem[] }> = [];

  for (const item of sorted) {
    const lastRow = rows[rows.length - 1];
    if (lastRow && Math.abs(item.ty - lastRow.anchorY) <= Math.max(2.5, lastRow.height * 0.45)) {
      lastRow.items.push(item);
      lastRow.height = Math.max(lastRow.height, item.h);
    } else {
      rows.push({ anchorY: item.ty, height: item.h, items: [item] });
    }
  }

  const lineStrings: string[] = [];
  let prevAnchorY: number | null = null;
  let prevHeight = 12;

  for (const row of rows) {
    row.items.sort((a, b) => a.tx - b.tx);
    let line = "";
    let prevRight: number | null = null;
    let prevWidth = 0;

    for (const it of row.items) {
      const part = it.str;
      if (!line) {
        line = part;
      } else {
        const gap = prevRight !== null ? it.tx - prevRight : 999;
        const needSpace =
          !line.endsWith(" ") &&
          !part.startsWith(" ") &&
          (prevWidth <= 0 || gap > Math.max(1.5, it.h * 0.16));
        line += (needSpace ? " " : "") + part;
      }
      prevWidth = it.w;
      prevRight = it.tx + it.w;
    }

    const trimmedLine = line.trim();
    if (!trimmedLine) continue;

    if (prevAnchorY !== null && prevAnchorY - row.anchorY > Math.max(prevHeight, row.height) * 1.75) {
      lineStrings.push("");
    }
    lineStrings.push(trimmedLine);
    prevAnchorY = row.anchorY;
    prevHeight = row.height;
  }

  return {
    rawPageText: lineStrings.join("\n"),
    nonEmptyCount: positioned.length,
    firstItem: sorted[0] ?? null
  };
}

export async function extractPdfFromDocument(
  doc: PdfDocumentProxyLike,
  fileName: string
): Promise<ParsedFileResult> {
  const title = stripFileExtension(fileName);
  const blocks: ParsedBlock[] = [];
  const pages: ParsedPageText[] = [];
  let rawTextItemCount = 0;

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const grouped = groupPdfItemsIntoLines(content.items);
    rawTextItemCount += grouped.nonEmptyCount;

    const text = cleanExtractedText(grouped.rawPageText);
    if (text) {
      pages.push({ page: p, text });
      const first = grouped.firstItem;
      const vw = Math.max(1, viewport.width);
      const vh = Math.max(1, viewport.height);
      blocks.push({
        type: "paragraph",
        text,
        heading_path: [`Page ${p}`],
        page: p,
        bbox: first
          ? {
              x: Number((first.tx / vw).toFixed(3)),
              y: Number(Math.max(0, 1 - first.ty / vh - 0.04).toFixed(3)),
              w: 0.9,
              h: 0.12
            }
          : null
      });
    }
  }

  const joinedText = pages.map((p) => p.text).join("\n\n");
  return {
    title,
    text: joinedText,
    blocks,
    pages,
    pageCount: doc.numPages,
    charCount: joinedText.length,
    rawTextItemCount
  };
}

export async function parseBrowserFile(file: File): Promise<ParsedFileResult> {
  const name = file.name;
  const title = stripFileExtension(name);
  const lower = name.toLowerCase();

  if (lower.endsWith(".pdf")) {
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjs.getDocument({
      data: bytes,
      isEvalSupported: false,
      cMapUrl: "/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/standard_fonts/"
    }).promise;
    return extractPdfFromDocument(doc as unknown as PdfDocumentProxyLike, name);
  }

  if (lower.endsWith(".docx")) {
    const mammoth = await import("mammoth");
    const buf = await file.arrayBuffer();
    const res = await mammoth.extractRawText({ arrayBuffer: buf });
    const text = cleanExtractedText(res.value);
    return { title, text, pageCount: null, charCount: text.length };
  }

  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) {
    const Papa = (await import("papaparse")).default;
    const raw = await file.text();
    const parsed = Papa.parse<string[]>(raw, { skipEmptyLines: true });
    const rows = parsed.data;
    if (rows.length > 0) {
      const header = `| ${rows[0]!.join(" | ")} |`;
      const sep = `| ${rows[0]!.map(() => "---").join(" | ")} |`;
      const body = rows.slice(1).map((r) => `| ${r.join(" | ")} |`);
      const text = [header, sep, ...body].join("\n");
      return { title, text, pageCount: null, charCount: text.length };
    }
    return { title, text: raw, pageCount: null, charCount: raw.length };
  }

  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    const raw = await file.text();
    const doc = new DOMParser().parseFromString(raw, "text/html");
    doc.querySelectorAll("script,style,noscript").forEach((n) => n.remove());
    const text = cleanExtractedText(doc.body.textContent ?? "");
    return { title, text, pageCount: null, charCount: text.length };
  }

  const rawText = await file.text();
  return { title, text: rawText, pageCount: null, charCount: rawText.length };
}
