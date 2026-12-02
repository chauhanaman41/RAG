import type { LabParams, ModeId, PresetId } from "./schemas";
import { normalizeQuery, sha256Hex } from "./text";

export interface CacheKeyInput {
  sessionId: string;
  workspaceId: string;
  docIds: string[];
  chunkVersionHash?: string;
  mode: ModeId;
  preset: PresetId;
  reranker: string;
  llm: string;
  refuseBelow: number;
  confidentAbove: number;
  labParams?: LabParams;
  instructions?: string;
  question: string;
}

export async function buildQueryCacheKey(input: CacheKeyInput): Promise<string> {
  const docSetHash = (
    await sha256Hex(`${[...input.docIds].sort().join(",")}:${input.chunkVersionHash ?? ""}`)
  ).slice(0, 16);
  const labHash = (await sha256Hex(JSON.stringify(input.labParams ?? {}))).slice(0, 12);
  const instrHash = (await sha256Hex((input.instructions ?? "").trim())).slice(0, 12);
  const qHash = await sha256Hex(normalizeQuery(input.question));

  return [
    "cache",
    input.sessionId,
    input.workspaceId,
    docSetHash,
    input.mode,
    input.preset,
    input.reranker,
    input.llm,
    input.refuseBelow.toFixed(2),
    input.confidentAbove.toFixed(2),
    labHash,
    instrHash,
    qHash
  ].join(":");
}
