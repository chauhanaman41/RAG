import { cleanExtractedText, type ParsedBlock } from "@inkwell/core";

export interface ParsedFileResult {
  title: string;
  text: string;
  blocks?: ParsedBlock[];
}

export async function parseBrowserFile(file: File): Promise<ParsedFileResult> {
  const name = file.name;
  const lower = name.toLowerCase();

  if (lower.endsWith(".pdf")) {
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise;
    const meta = await doc.getMetadata().catch(() => null);
    const pdfMetaTitle =
      meta && typeof (meta.info as Record<string, unknown> | undefined)?.Title === "string"
        ? String((meta.info as Record<string, unknown>).Title).trim()
        : "";
    const looksOpaqueFilename = /^[-_a-zA-Z0-9]{10,}\.pdf$/i.test(name) && !name.includes(" ");
    const displayTitle =
      looksOpaqueFilename && pdfMetaTitle && !/^untitled$/i.test(pdfMetaTitle)
        ? pdfMetaTitle
        : name;

    const blocks: ParsedBlock[] = [];
    const pageTexts: string[] = [];

    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const lines: Array<{ str: string; y: number; x: number; w: number; h: number }> = [];

      for (const item of content.items) {
        if (!("str" in item) || !item.str.trim()) continue;
        const tx = item.transform;
        lines.push({
          str: item.str,
          x: tx[4] / viewport.width,
          y: 1 - tx[5] / viewport.height,
          w: (item.width || 40) / viewport.width,
          h: Math.abs(tx[3] || 12) / viewport.height
        });
      }

      const rawText = lines.map((l) => l.str).join(" ");
      const text = cleanExtractedText(rawText);
      if (text) {
        pageTexts.push(text);
        const first = lines[0];
        blocks.push({
          type: "paragraph",
          text,
          heading_path: [`Page ${p}`],
          page: p,
          bbox: first
            ? {
                x: Number(first.x.toFixed(3)),
                y: Number(Math.max(0, first.y - 0.04).toFixed(3)),
                w: 0.9,
                h: 0.12
              }
            : null
        });
      }
    }

    return {
      title: displayTitle,
      text: pageTexts.join("\n\n"),
      blocks
    };
  }

  if (lower.endsWith(".docx")) {
    const mammoth = await import("mammoth");
    const buf = await file.arrayBuffer();
    const res = await mammoth.extractRawText({ arrayBuffer: buf });
    return { title: name, text: res.value };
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
      return { title: name, text: [header, sep, ...body].join("\n") };
    }
    return { title: name, text: raw };
  }

  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    const raw = await file.text();
    const doc = new DOMParser().parseFromString(raw, "text/html");
    doc.querySelectorAll("script,style,noscript").forEach((n) => n.remove());
    return { title: name, text: (doc.body.textContent ?? "").trim() };
  }

  return { title: name, text: await file.text() };
}
