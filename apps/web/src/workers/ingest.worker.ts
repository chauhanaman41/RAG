import { buildIngestBatches, type WorkerChunkRequest, type WorkerChunkResponse } from "@/lib/chunk-batches";

self.addEventListener("message", async (ev: MessageEvent<WorkerChunkRequest>) => {
  try {
    const res = await buildIngestBatches(ev.data);
    self.postMessage(res);
  } catch (err) {
    self.postMessage({
      id: ev.data.id,
      template: "general",
      docHash: "",
      totalChunks: 0,
      batches: [],
      error: err instanceof Error ? err.message : "Worker chunking error"
    } satisfies WorkerChunkResponse);
  }
});
