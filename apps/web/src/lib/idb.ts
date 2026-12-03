const DB_NAME = "inkwell_local_v1";
const DB_VERSION = 2;

export interface StoredOriginalFile {
  doc_id: string;
  name: string;
  mime: string;
  bytes: ArrayBuffer;
  saved_at: string;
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
      if (db.objectStoreNames.contains("pending_batches")) {
        db.deleteObjectStore("pending_batches");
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

export async function clearAllLocalData(): Promise<void> {
  try {
    await runTx("originals", "readwrite", (s) => s.clear());
  } catch {
    // Ignore
  }
}
