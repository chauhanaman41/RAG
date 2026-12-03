import { normalizeQuery, sha256Hex } from "./text";

export interface CacheKeyInput {
  sessionId: string;
  workspaceId: string;
  docIds: string[];
  docHashes?: string[];
  chunkVersionHash?: string;
  llm: string;
  promptVersion?: string;
  question: string;
}

export async function buildQueryCacheKey(input: CacheKeyInput): Promise<string> {
  const sortedIds = [...input.docIds].sort().join(",");
  const sortedHashes = [...(input.docHashes ?? [])].sort().join(",");
  const promptVer = input.promptVersion ?? "v1";
  const docSetHash = (
    await sha256Hex(
      `${sortedIds}|${sortedHashes}|${input.chunkVersionHash ?? ""}|${promptVer}`
    )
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
