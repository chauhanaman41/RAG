import type { IngestBatch } from "@inkwell/core";

const DB_NAME = "inkwell_local_v1";
const DB_VERSION = 1;

export interface StoredOriginalFile {
  doc_id: string;
  name: string;
  mime: string;
  bytes: ArrayBuffer;
  saved_at: string;
}

export interface PendingBatchRecord {
  key: string;
  doc_id: string;
  created_at?: number;
  batch: IngestBatch;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("originals")) {
        db.createObjectStore("originals", { keyPath: "doc_id" });
      }
      if (!db.objectStoreNames.contains("pending_batches")) {
        db.createObjectStore("pending_batches", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

async function runTx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = fn(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IDB tx failed"));
  });
}

export async function saveOriginalFile(record: StoredOriginalFile): Promise<void> {
  try {
    await runTx("originals", "readwrite", (s) => s.put(record));
  } catch {
    // Graceful no-op if IDB unavailable
  }
}

export async function getOriginalFile(docId: string): Promise<StoredOriginalFile | null> {
  try {
    return (await runTx<StoredOriginalFile | undefined>("originals", "readonly", (s) => s.get(docId))) ?? null;
  } catch {
    return null;
  }
}

export async function queuePendingBatch(docId: string, batch: IngestBatch): Promise<void> {
  try {
    const record: PendingBatchRecord = {
      key: `${docId}::${batch.batch_index}`,
      doc_id: docId,
      created_at: Date.now(),
      batch
    };
    await runTx("pending_batches", "readwrite", (s) => s.put(record));
  } catch {
    // Ignore
  }
}

export async function removePendingBatch(docId: string, batchIndex: number): Promise<void> {
  try {
    await runTx("pending_batches", "readwrite", (s) => s.delete(`${docId}::${batchIndex}`));
  } catch {
    // Ignore
  }
}

export async function clearPendingBatchesForDoc(docId: string): Promise<void> {
  try {
    const all = await listPendingBatches();
    for (const rec of all) {
      if (rec.doc_id === docId) {
        await runTx("pending_batches", "readwrite", (s) => s.delete(rec.key));
      }
    }
  } catch {
    // Ignore
  }
}

export async function clearAllPendingBatches(): Promise<void> {
  try {
    await runTx("pending_batches", "readwrite", (s) => s.clear());
  } catch {
    // Ignore
  }
}

export async function listPendingBatches(): Promise<PendingBatchRecord[]> {
  try {
    return (await runTx<PendingBatchRecord[]>("pending_batches", "readonly", (s) => s.getAll())) ?? [];
  } catch {
    return [];
  }
}

export async function clearAllLocalData(): Promise<void> {
  try {
    await runTx("originals", "readwrite", (s) => s.clear());
    await runTx("pending_batches", "readwrite", (s) => s.clear());
  } catch {
    // Ignore
  }
}
