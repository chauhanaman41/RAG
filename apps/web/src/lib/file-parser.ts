import {
  cleanExtractedText,
  splitTextIntoVirtualSections,
  stripFileExtension,
  type ParsedBlock
} from "@inkwell/core";

export const MAX_UPLOAD_FILE_BYTES = 15 * 1024 * 1024;

export function classifyPdfError(err: unknown, fileName: string): Error {
  const name =
    err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
  const msg = err instanceof Error ? err.message : String(err);
  if (name === "PasswordException" || /password/i.test(msg)) {
    return new Error(
      `"${fileName}" is password-protected. Please remove the password and upload an unlocked PDF.`
    );
  }
  return new Error(`Could not read PDF "${fileName}": the file appears corrupted or invalid.`);
}

export interface ParsedPageText {
  page: number;
  text: string;
}

export interface ParsedFileResult {
  title: string;
  text: string;
  blocks?: ParsedBlock[];
  pages?: ParsedPageText[];
  pagesMap: Record<string, string>;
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
  destroy?: () => Promise<void>;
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

  if (!doc || !Number.isFinite(doc.numPages) || doc.numPages < 1) {
    return {
      title,
      text: "",
      blocks,
      pages,
      pagesMap: {},
      pageCount: 0,
      charCount: 0,
      rawTextItemCount: 0
    };
  }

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
  const pagesMap: Record<string, string> = {};
  for (const p of pages) {
    pagesMap[String(p.page)] = p.text;
  }
  return {
    title,
    text: joinedText,
    blocks,
    pages,
    pagesMap,
    pageCount: doc.numPages,
    charCount: joinedText.length,
    rawTextItemCount
  };
}

export async function parseBrowserFile(file: File): Promise<ParsedFileResult> {
  const name = file.name?.trim() ?? "";
  if (!name) {
    throw new Error("Invalid file: missing filename.");
  }
  if (!Number.isFinite(file.size) || file.size < 0) {
    throw new Error(`Invalid file size for "${name}".`);
  }
  const title = stripFileExtension(name);
  const lower = name.toLowerCase();

  if (file.size > MAX_UPLOAD_FILE_BYTES) {
    throw new Error(
      `File too large: "${name}" (${(file.size / (1024 * 1024)).toFixed(1)} MB) exceeds the 15 MB file limit.`
    );
  }

  if (lower.endsWith(".pdf")) {
    let doc: (PdfDocumentProxyLike & { destroy?: () => Promise<void> }) | null = null;
    try {
      const pdfjs = await import("pdfjs-dist");
      if (typeof window !== "undefined") {
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const loadingTask = pdfjs.getDocument({
        data: bytes,
        isEvalSupported: false,
        cMapUrl: "/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/standard_fonts/"
      });
      doc = (await loadingTask.promise) as unknown as PdfDocumentProxyLike;
      return await extractPdfFromDocument(doc, name);
    } catch (err) {
      throw classifyPdfError(err, name);
    } finally {
      await doc?.destroy?.().catch(() => {});
    }
  }

  if (lower.endsWith(".docx")) {
    try {
      const mammoth = await import("mammoth");
      const buf = await file.arrayBuffer();
      const input =
        typeof window === "undefined" && typeof Buffer !== "undefined"
          ? { buffer: Buffer.from(buf) }
          : { arrayBuffer: buf };
      const res = await mammoth.extractRawText(input as unknown as { arrayBuffer: ArrayBuffer });
      const text = cleanExtractedText(res.value);
      return {
        title,
        text,
        pagesMap: splitTextIntoVirtualSections(text),
        pageCount: null,
        charCount: text.length
      };
    } catch {
      throw new Error(`Could not read DOCX "${name}": the file appears corrupted or invalid.`);
    }
  }

  if (lower.endsWith(".md") || lower.endsWith(".txt")) {
    const rawText = await file.text();
    const text = cleanExtractedText(rawText);
    return {
      title,
      text,
      pagesMap: splitTextIntoVirtualSections(text),
      pageCount: null,
      charCount: text.length
    };
  }

  throw new Error(`Unsupported file type "${name}". Supported formats: PDF, DOCX, MD, TXT.`);
}
