import { getConfig } from "./config";
import { fnv1a32, tokenizeWords } from "./text";

export interface SparseVector {
  indices: number[];
  values: number[];
}

/**
 * Deterministic BM25-compatible sparse hash encoder (2^20 buckets).
 * Uses FNV-1a modulo bucket count with sublinear TF weighting (1 + ln(tf)).
 */
export function encodeSparseBm25(
  text: string,
  buckets: number = getConfig().limits.chunking.sparse_buckets
): SparseVector {
  const tokens = tokenizeWords(text);
  if (tokens.length === 0) return { indices: [], values: [] };

  const bucketCounts = new Map<number, number>();
  for (const tok of tokens) {
    const bucket = fnv1a32(tok) % buckets;
    bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1);
  }

  const sorted = [...bucketCounts.entries()].sort((a, b) => a[0] - b[0]);
  return {
    indices: sorted.map(([idx]) => idx),
    values: sorted.map(([, tf]) => Number((1 + Math.log(tf)).toFixed(4)))
  };
}

export function sparseDotScore(a: SparseVector, b: SparseVector): number {
  if (a.indices.length === 0 || b.indices.length === 0) return 0;
  let i = 0;
  let j = 0;
  let sum = 0;
  while (i < a.indices.length && j < b.indices.length) {
    const ai = a.indices[i]!;
    const bj = b.indices[j]!;
    if (ai === bj) {
      sum += a.values[i]! * b.values[j]!;
      i++;
      j++;
    } else if (ai < bj) {
      i++;
    } else {
      j++;
    }
  }
  return sum;
}
