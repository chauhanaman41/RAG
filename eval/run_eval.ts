import fs from "node:fs";
import path from "node:path";
import { MAX_WORKSPACE_CHARS, type TemplateId } from "@inkwell/core";
import { ProviderRouter, runQueryPipeline, runUnifiedIngest } from "@inkwell/providers";

interface GoldenDoc {
  doc_id: string;
  doc_title: string;
  template: TemplateId;
  text: string;
}

interface GoldenQuestion {
  id: string;
  kind: "factual" | "overview" | "unanswerable";
  q: string;
  expected_doc: string | null;
  expected_terms: string[];
  answerable: boolean;
}

async function main() {
  const gsPath = path.resolve(process.cwd(), "eval/golden_set.json");
  const golden = JSON.parse(fs.readFileSync(gsPath, "utf8")) as {
    documents: GoldenDoc[];
    questions: GoldenQuestion[];
  };

  const router = new ProviderRouter();
  const sessionId = "eval_session_golden";
  const ip = "127.0.0.1";

  let ingested = 0;
  for (const doc of golden.documents) {
    const res = await runUnifiedIngest({
      router,
      sessionId,
      ip,
      input: {
        title: doc.doc_title,
        workspace_id: "default",
        text: doc.text,
        page_count: 1,
        pages: { "1": doc.text },
        source_type: "paste"
      }
    });
    if (res.ok) ingested++;
  }

  let liveSample: Record<string, unknown> | null = null;
  if (process.argv.includes("--live-llm") && golden.questions[0]) {
    const q = golden.questions[0];
    let llmCalls = 0;
    let text = "";
    for await (const ev of runQueryPipeline({
      router,
      sessionId,
      ip,
      request: {
        q: q.q,
        workspace: "default",
        thread: "ask",
        history: [],
        preset: "balanced",
        pinned_doc_ids: [],
        mode: "standard"
      }
    })) {
      if (ev.type === "answer.delta") text += ev.delta;
      if (ev.type === "done") llmCalls = ev.llm_calls_used;
    }
    liveSample = { question: q.q, llm_calls_used: llmCalls, sample_len: text.length };
  }

  console.log(
    JSON.stringify(
      {
        ingested_docs: ingested,
        max_workspace_chars: MAX_WORKSPACE_CHARS,
        total_questions: golden.questions.length,
        live_sample: liveSample
      },
      null,
      2
    )
  );
}

void main();
