import { QdrantVectorStore } from "@inkwell/providers";

async function main() {
  const url = process.env.QDRANT_URL;
  const apiKey = process.env.QDRANT_API_KEY ?? "";
  const collection = process.env.QDRANT_COLLECTION || "inkwell_v1";

  if (!url) {
    console.error("QDRANT_URL is not set. Set QDRANT_URL and QDRANT_API_KEY in .env to bootstrap Qdrant.");
    process.exit(1);
  }

  const store = new QdrantVectorStore(url, apiKey, collection);
  await store.ensureCollection();
  const hb = await store.heartbeat();
  console.log(JSON.stringify({ ok: hb.ok, collection, latency_ms: hb.latency_ms }, null, 2));
}

void main();
