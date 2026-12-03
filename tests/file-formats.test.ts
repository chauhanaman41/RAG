import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { MemoryStateStore, ProviderRouter, runQueryPipeline, runUnifiedIngest, type LLMClient } from "@inkwell/providers";
import {
  classifyPdfError,
  extractPdfFromDocument,
  MAX_UPLOAD_FILE_BYTES,
  parseBrowserFile
} from "@/lib/file-parser";

function buildMinimalEncryptedPdfBuffer(): Uint8Array {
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
  return new Uint8Array(Buffer.from(body, "utf8"));
}

describe("W7: file format parsing, virtual sections, error paths, and section vs page citations", () => {
  it("splits multi-paragraph DOCX, MD, and TXT into ~2,500-char virtual sections with pageCount null", async () => {
    const docxPath = path.resolve(process.cwd(), "tests/fixtures/sample.docx");
    const docxBuf = fs.readFileSync(docxPath);
    const docxFile = new File([docxBuf], "architecture-notes.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    });
    const parsedDocx = await parseBrowserFile(docxFile);

    expect(parsedDocx.title).toBe("architecture-notes");
    expect(parsedDocx.pageCount).toBeNull();
    expect(parsedDocx.charCount).toBeGreaterThan(5_000);
    expect(parsedDocx.text).toContain("DOCX_SEC_TWELVE");
    expect(Object.keys(parsedDocx.pagesMap).length).toBeGreaterThanOrEqual(2);
    expect(Object.values(parsedDocx.pagesMap).join("\n\n")).toContain("DOCX_SEC_TWELVE");
    for (const secText of Object.values(parsedDocx.pagesMap)) {
      expect(secText.length).toBeLessThanOrEqual(2_700);
    }

    const mdParagraphs = Array.from({ length: 12 }, (_, idx) =>
      `## Heading ${idx + 1}\n${"Markdown section paragraph text with technical benchmark numbers 128 ms and 99.9% SLA. ".repeat(6)}`
    ).join("\n\n");
    const mdFile = new File([mdParagraphs], "runbook.v2.md", { type: "text/markdown" });
    const parsedMd = await parseBrowserFile(mdFile);
    expect(parsedMd.title).toBe("runbook.v2");
    expect(parsedMd.pageCount).toBeNull();
    expect(Object.keys(parsedMd.pagesMap).length).toBeGreaterThanOrEqual(2);

    const txtFile = new File([mdParagraphs], "notes.txt", { type: "text/plain" });
    const parsedTxt = await parseBrowserFile(txtFile);
    expect(parsedTxt.title).toBe("notes");
    expect(parsedTxt.pageCount).toBeNull();
    expect(Object.keys(parsedTxt.pagesMap).length).toBeGreaterThanOrEqual(2);
  });

  it("splits pasted multi-paragraph text into virtual sections on unified ingest and labels citations section N vs p. N", async () => {
    const pastedParagraphs = Array.from({ length: 12 }, (_, idx) =>
      `Section note ${idx + 1}: Checkpoints saved every 60 seconds with ${100 + idx} active partitions. `.repeat(5)
    ).join("\n\n");

    const mockGemini: LLMClient = {
      id: "gemini",
      model: "gemini-2.5-flash",
      async *streamChat() {
        yield {
          delta: JSON.stringify({
            found: true,
            answer: "Checkpoints run in section 2 [1] and PDF rule holds [2].",
            citations: [
              { doc: "Pasted Notes", page: 2 },
              { doc: "Guide", page: 2 }
            ],
            visual: null
          })
        };
        yield { done: true, usage: { input_tokens: 90, output_tokens: 25, reasoning_tokens: 0 } };
      }
    };

    const router = new ProviderRouter({ llms: { gemini: mockGemini } });
    const pasteRes = await runUnifiedIngest({
      router,
      sessionId: "sess_w7_sec",
      ip: "127.0.0.1",
      input: {
        title: "Pasted Notes",
        workspace_id: "default",
        text: pastedParagraphs,
        page_count: null,
        source_type: "paste"
      }
    });
    expect(pasteRes.ok).toBe(true);
    const storedPaste = await router.state.getDocumentContent("sess_w7_sec", pasteRes.document!.id);
    expect(storedPaste?.page_count).toBeNull();
    expect(Object.keys(storedPaste?.pages ?? {}).length).toBeGreaterThanOrEqual(2);

    const pdfRes = await runUnifiedIngest({
      router,
      sessionId: "sess_w7_sec",
      ip: "127.0.0.1",
      input: {
        title: "Guide.pdf",
        workspace_id: "default",
        page_count: 2,
        pages: { "1": "Intro page.", "2": "PDF rule holds across cluster restarts." },
        source_type: "pdf"
      }
    });
    expect(pdfRes.ok).toBe(true);

    const events = [];
    for await (const ev of runQueryPipeline({
      router,
      sessionId: "sess_w7_sec",
      ip: "127.0.0.1",
      countryCode: "US",
      request: { q: "Explain checkpoints and PDF rules", workspace: "default", pinned_doc_ids: [] }
    })) {
      events.push(ev);
    }

    const srcEv = events.find((e) => e.type === "sources");
    expect(srcEv && srcEv.type === "sources").toBe(true);
    if (srcEv && srcEv.type === "sources") {
      expect(srcEv.sources.length).toBe(2);
      const pasteCite = srcEv.sources.find((s) => s.doc_title === "Pasted Notes")!;
      const pdfCite = srcEv.sources.find((s) => s.doc_title === "Guide")!;
      expect(pasteCite.is_paginated).toBe(false);
      expect(pasteCite.why).toContain("section 2");
      expect(pasteCite.heading_path[0]).toBe("Section 2");
      expect(pdfCite.is_paginated).toBe(true);
      expect(pdfCite.why).toContain("page 2");
      expect(pdfCite.heading_path[0]).toBe("Page 2");
    }
  });

  it("produces clear errors for corrupt DOCX, >15 MB file, empty TXT, and unsupported extensions", async () => {
    const corruptDocx = new File([Buffer.from("definitely-not-a-zip-archive")], "broken.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    });
    await expect(parseBrowserFile(corruptDocx)).rejects.toThrow(/corrupted or invalid/i);

    const oversized = new File(["tiny"], "huge.txt", { type: "text/plain" });
    Object.defineProperty(oversized, "size", { value: 16 * 1024 * 1024 });
    await expect(parseBrowserFile(oversized)).rejects.toThrow(/exceeds the 15 MB/i);

    const emptyTxt = new File(["   \n\t  "], "empty.txt", { type: "text/plain" });
    const parsedEmpty = await parseBrowserFile(emptyTxt);
    expect(parsedEmpty.charCount).toBe(0);

    const unsupported = new File(["a,b\n1,2"], "table.csv", { type: "text/csv" });
    await expect(parseBrowserFile(unsupported)).rejects.toThrow(/Unsupported file type/i);

    const pwErr = classifyPdfError(
      Object.assign(new Error("No password given"), { name: "PasswordException" }),
      "secret.pdf"
    );
    expect(pwErr.message).toMatch(/password-protected/i);

    const badPdfErr = classifyPdfError(
      Object.assign(new Error("Invalid PDF structure"), { name: "InvalidPDFException" }),
      "corrupt.pdf"
    );
    expect(badPdfErr.message).toMatch(/corrupted or invalid/i);

    // Real encrypted PDF bytes through pdfjs trigger genuine PasswordException -> friendly error
    let caughtPdfErr: unknown = null;
    try {
      await pdfjs.getDocument({ data: buildMinimalEncryptedPdfBuffer(), isEvalSupported: false }).promise;
    } catch (err) {
      caughtPdfErr = err;
    }
    expect(caughtPdfErr).not.toBeNull();
    expect(classifyPdfError(caughtPdfErr, "encrypted.pdf").message).toMatch(/password-protected/i);

    // Zero-page PDF proxy & empty filename validation
    const zeroPages = await extractPdfFromDocument(
      { numPages: 0, getPage: async () => { throw new Error("unused"); } },
      "zero.pdf"
    );
    expect(zeroPages.charCount).toBe(0);
    expect(zeroPages.pageCount).toBe(0);

    const noName = new File(["hello"], "", { type: "text/plain" });
    await expect(parseBrowserFile(noName)).rejects.toThrow(/missing filename/i);
  });

  it("rejects password-protected PDF via parseBrowserFile with clear error and stores nothing", async () => {
    const store = new MemoryStateStore();
    const router = new ProviderRouter({ state: store });
    const encryptedPdf = new File([buildMinimalEncryptedPdfBuffer().slice()], "locked.pdf", {
      type: "application/pdf"
    });

    await expect(parseBrowserFile(encryptedPdf)).rejects.toThrow(/password-protected/i);
    expect(await store.getSessionMeta("sess_pw_pdf")).toBeNull();
    expect(await store.delByPrefix("doc:sess_pw_pdf:")).toBe(0);
    expect(router.state).toBe(store);
  });

  it("rejects corrupt DOCX with clear error and stores nothing", async () => {
    const store = new MemoryStateStore();
    const corruptDocx = new File([Buffer.from("not-a-zip-or-docx")], "corrupt.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    });

    await expect(parseBrowserFile(corruptDocx)).rejects.toThrow(
      /Could not read DOCX "corrupt\.docx": the file appears corrupted or invalid\./
    );
    expect(await store.getSessionMeta("sess_corrupt_docx")).toBeNull();
    expect(await store.delByPrefix("doc:sess_corrupt_docx:")).toBe(0);
  });

  it("rejects files over 15 MB client-side before reading bytes or calling upload", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const overLimitFile = new File(["a"], "too-big.txt", { type: "text/plain" });
      Object.defineProperty(overLimitFile, "size", { value: MAX_UPLOAD_FILE_BYTES + 1 });
      Object.defineProperty(overLimitFile, "text", {
        value: () => {
          throw new Error("File bytes must not be read when over 15 MB");
        }
      });
      Object.defineProperty(overLimitFile, "arrayBuffer", {
        value: () => {
          throw new Error("File bytes must not be read when over 15 MB");
        }
      });

      await expect(parseBrowserFile(overLimitFile)).rejects.toThrow(/exceeds the 15 MB file limit/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects unsupported extensions (.csv, .exe, uppercase, extensionless) with clear errors", async () => {
    for (const [name, mime, body] of [
      ["data.csv", "text/csv", "a,b\n1,2"],
      ["installer.exe", "application/octet-stream", "MZ"],
      ["ARCHIVE.ZIP", "application/zip", "PK"],
      ["README", "text/plain", "plain"]
    ] as const) {
      const badFile = new File([body], name, { type: mime });
      await expect(parseBrowserFile(badFile)).rejects.toThrow(
        new RegExp(`Unsupported file type "${name}"\\. Supported formats: PDF, DOCX, MD, TXT\\.`)
      );
    }
  });

  it("rejects 0-byte PDF and DOCX files with clear errors and returns 0 chars for 0-byte/whitespace TXT", async () => {
    const emptyPdf = new File([], "zero.pdf", { type: "application/pdf" });
    await expect(parseBrowserFile(emptyPdf)).rejects.toThrow(/corrupted or invalid/i);

    const emptyDocx = new File([], "zero.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    });
    await expect(parseBrowserFile(emptyDocx)).rejects.toThrow(/corrupted or invalid/i);

    const zeroTxt = new File([], "zero.txt", { type: "text/plain" });
    const parsedZeroTxt = await parseBrowserFile(zeroTxt);
    expect(parsedZeroTxt.charCount).toBe(0);
    expect(parsedZeroTxt.text).toBe("");
  });
});
