import { normalizeQuery, sha256Hex } from "./text";

export interface CacheKeyInput {
  sessionId: string;
  workspaceId: string;
  docIds: string[];
  chunkVersionHash?: string;
  llm: string;
  question: string;
}

export async function buildQueryCacheKey(input: CacheKeyInput): Promise<string> {
  const docSetHash = (
    await sha256Hex(`${[...input.docIds].sort().join(",")}:${input.chunkVersionHash ?? ""}`)
  ).slice(0, 16);
  const qHash = await sha256Hex(normalizeQuery(input.question));

  return [
    "cache",
    input.sessionId,
    input.workspaceId,
    docSetHash,
    input.llm,
    qHash
  ].join(":");
}
