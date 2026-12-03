import {
  cleanExtractedText,
  getConfig,
  MAX_WORKSPACE_CHARS,
  sha256Hex,
  splitTextIntoVirtualSections,
  stripFileExtension,
  type UnifiedIngestInput
} from "@inkwell/core";
import type { ProviderRouter } from "../router";
import type { DocumentMeta, StoredDocumentContent } from "../types";

export interface UnifiedIngestResult {
  ok: boolean;
  status: number;
  deduplicated: boolean;
  already_in_workspace?: boolean;
  message: string;
  document?: DocumentMeta;
  workspace_chars: number;
  max_workspace_chars: number;
}

function generateDocId(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  const rand = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `doc_${Date.now().toString(36)}_${rand}`;
}

export function workspaceTotalChars(documents: DocumentMeta[], workspaceId: string): number {
  return documents
    .filter((d) => d.workspace_ids.includes(workspaceId))
    .reduce((sum, d) => sum + (d.char_count ?? 0), 0);
}

export async function runUnifiedIngest(params: {
  router: ProviderRouter;
  sessionId: string;
  ip: string;
  input: UnifiedIngestInput;
}): Promise<UnifiedIngestResult> {
  const { router, sessionId, ip, input } = params;
  const cfg = getConfig().limits;
  const maxChars = MAX_WORKSPACE_CHARS;

  await router.state.touchSession(
    sessionId,
    cfg.session_advisory.ttl_days,
    cfg.session_advisory.touch_debounce_seconds
  );

  let session = await router.state.getSessionMeta(sessionId);
  if (!session) {
    const now = new Date().toISOString();
    session = {
      session_id: sessionId,
      created_at: now,
      last_active_at: now,
      workspaces: [
        {
          id: "default",
          name: "Default Notebook",
          doc_ids: [],
          created_at: now,
          updated_at: now
        }
      ],
      documents: [],
      chunk_version: 1
    };
  }

  const workspace =
    session.workspaces.find((w) => w.id === input.workspace_id) ?? session.workspaces[0]!;
  const currentWsChars = workspaceTotalChars(session.documents, workspace.id);

  // Normalize pages map and full text consistently
  const cleanedPages: Record<string, string> = {};
  if (input.pages && Object.keys(input.pages).length > 0) {
    const sortedKeys = Object.keys(input.pages).sort((a, b) => Number(a) - Number(b));
    for (const key of sortedKeys) {
      const cleaned = cleanExtractedText(input.pages[key] ?? "");
      if (cleaned) cleanedPages[key] = cleaned;
    }
  }

  const fullText =
    Object.keys(cleanedPages).length > 0
      ? Object.values(cleanedPages).join("\n\n")
      : cleanExtractedText(input.text ?? "");

  if (!fullText) {
    return {
      ok: false,
      status: 400,
      deduplicated: false,
      message: "No readable text found in document.",
      workspace_chars: currentWsChars,
      max_workspace_chars: maxChars
    };
  }

  if (Object.keys(cleanedPages).length === 0) {
    if (input.page_count === null || input.page_count === undefined) {
      Object.assign(cleanedPages, splitTextIntoVirtualSections(fullText));
    } else {
      cleanedPages["1"] = fullText;
    }
  }

  const charCount = fullText.length;
  const docHash = await sha256Hex(fullText);
  const title = stripFileExtension(input.title);

  // Deduplicate by SHA-256 content hash across the session
  const existing = session.documents.find((d) => d.doc_hash === docHash);
  if (existing) {
    if (existing.workspace_ids.includes(workspace.id)) {
      return {
        ok: true,
        status: 200,
        deduplicated: true,
        already_in_workspace: true,
        message: `Already uploaded: "${existing.title || existing.doc_title}" is already in this workspace.`,
        document: existing,
        workspace_chars: currentWsChars,
        max_workspace_chars: maxChars
      };
    }

    if (currentWsChars + (existing.char_count ?? 0) > maxChars) {
      return {
        ok: false,
        status: 413,
        deduplicated: false,
        message: `Workspace character limit exceeded (${(currentWsChars + (existing.char_count ?? 0)).toLocaleString()} / ${maxChars.toLocaleString()} chars). Delete a document to make room.`,
        workspace_chars: currentWsChars,
        max_workspace_chars: maxChars
      };
    }

    existing.workspace_ids.push(workspace.id);
    if (!workspace.doc_ids.includes(existing.id)) {
      workspace.doc_ids.push(existing.id);
    }
    workspace.updated_at = new Date().toISOString();
    session.chunk_version += 1;
    await router.state.saveSessionMeta(session);
    await router.state.delByPrefix(`cache:${sessionId}:`);

    return {
      ok: true,
      status: 200,
      deduplicated: true,
      already_in_workspace: false,
      message: `Already uploaded in another workspace; linked "${existing.title || existing.doc_title}" here.`,
      document: existing,
      workspace_chars: currentWsChars + (existing.char_count ?? 0),
      max_workspace_chars: maxChars
    };
  }

  // Enforce ~300k character workspace cap before storing
  if (currentWsChars + charCount > maxChars) {
    return {
      ok: false,
      status: 413,
      deduplicated: false,
      message: `Workspace limit exceeded: adding "${title}" (${charCount.toLocaleString()} chars) brings total to ${(currentWsChars + charCount).toLocaleString()} / ${maxChars.toLocaleString()} chars. Delete an existing document first.`,
      workspace_chars: currentWsChars,
      max_workspace_chars: maxChars
    };
  }

  if (session.documents.length >= cfg.session_advisory.max_files) {
    return {
      ok: false,
      status: 413,
      deduplicated: false,
      message: `File limit reached (${cfg.session_advisory.max_files} files per session). Delete an existing document first.`,
      workspace_chars: currentWsChars,
      max_workspace_chars: maxChars
    };
  }

  // Per-IP burst check (protect free Redis writes)
  const burst = await router.state.checkSlidingWindow(
    `burst:docs:${ip}`,
    cfg.per_ip.docs_per_hr,
    3600
  );
  if (!burst.allowed) {
    const waitSec = burst.retryAfterSeconds ?? 3600;
    const waitText =
      waitSec >= 60 ? `~${Math.ceil(waitSec / 60)} minute(s)` : `${waitSec} seconds`;
    return {
      ok: false,
      status: 429,
      deduplicated: false,
      message: `Document upload rate limit reached (${cfg.per_ip.docs_per_hr} documents/hour). Please try again in ${waitText}.`,
      workspace_chars: currentWsChars,
      max_workspace_chars: maxChars
    };
  }

  const now = new Date().toISOString();
  const id = generateDocId();
  const pageCount = input.page_count ?? null;

  const contentRecord: StoredDocumentContent = {
    id,
    title,
    doc_hash: docHash,
    page_count: pageCount,
    char_count: charCount,
    pages: cleanedPages,
    created_at: now
  };

  await router.state.saveDocumentContent(
    sessionId,
    contentRecord,
    cfg.session_advisory.ttl_days
  );

  const meta: DocumentMeta = {
    id,
    doc_id: id,
    title,
    doc_title: title,
    doc_hash: docHash,
    page_count: pageCount,
    char_count: charCount,
    workspace_ids: [workspace.id],
    status: "ready",
    created_at: now
  };

  session.documents.push(meta);
  if (!workspace.doc_ids.includes(id)) {
    workspace.doc_ids.push(id);
  }
  workspace.updated_at = now;
  session.chunk_version += 1;
  await router.state.saveSessionMeta(session);
  await router.state.delByPrefix(`cache:${sessionId}:`);

  console.info(
    JSON.stringify({
      event: "ingest_document",
      char_count: charCount,
      page_count: pageCount
    })
  );

  return {
    ok: true,
    status: 201,
    deduplicated: false,
    message: `Uploaded "${title}" (${charCount.toLocaleString()} chars${pageCount ? `, ${pageCount} pages` : ""}).`,
    document: meta,
    workspace_chars: currentWsChars + charCount,
    max_workspace_chars: maxChars
  };
}
