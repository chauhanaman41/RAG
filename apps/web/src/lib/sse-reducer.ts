import type {
  RetrievedSource,
  SSEEvent,
  UsageSummary,
  VizSpec
} from "@inkwell/core";

export interface StageTiming {
  stage: string;
  status: "running" | "done";
  ms?: number;
  startedAt: number;
}

export interface QueryRunState {
  running: boolean;
  stages: StageTiming[];
  routerInfo: {
    llm_provider: string;
    llm_model: string;
    banner?: string;
  } | null;
  sources: RetrievedSource[];
  answerRaw: string;
  viz: VizSpec | null;
  vizGrounded: boolean;
  usage: UsageSummary[];
  done: {
    answerable: "yes" | "partial" | "no";
    confidence: number;
    llm_calls_used: number;
    actual_cost_usd: 0;
    shadow_cost_usd: number;
    cache_hit: boolean;
    total_ms: number;
  } | null;
  error: {
    code: string;
    message: string;
    partial_answer?: string;
    retryable: boolean;
  } | null;
}

export const INITIAL_QUERY_STATE: QueryRunState = {
  running: false,
  stages: [],
  routerInfo: null,
  sources: [],
  answerRaw: "",
  viz: null,
  vizGrounded: true,
  usage: [],
  done: null,
  error: null
};

export type QueryAction =
  | { type: "reset" }
  | { type: "sse"; event: SSEEvent }
  | { type: "finish" };

export function queryReducer(state: QueryRunState, action: QueryAction): QueryRunState {
  if (action.type === "reset") {
    return { ...INITIAL_QUERY_STATE, running: true };
  }
  if (action.type === "finish") {
    return { ...state, running: false };
  }

  const ev = action.event;
  switch (ev.type) {
    case "stage.start": {
      const others = state.stages.filter((s) => s.stage !== ev.stage);
      return {
        ...state,
        stages: [...others, { stage: ev.stage, status: "running", startedAt: ev.ts }]
      };
    }
    case "stage.end": {
      const updated = state.stages.map((s) =>
        s.stage === ev.stage ? { ...s, status: "done" as const, ms: ev.ms } : s
      );
      return { ...state, stages: updated };
    }
    case "router":
      return {
        ...state,
        routerInfo: {
          llm_provider: ev.llm_provider,
          llm_model: ev.llm_model,
          banner: ev.banner
        }
      };
    case "sources":
      return { ...state, sources: ev.sources };
    case "answer.delta":
      return { ...state, answerRaw: state.answerRaw + ev.delta };
    case "viz":
      return { ...state, viz: ev.viz, vizGrounded: ev.grounded };
    case "usage":
      return { ...state, usage: [...state.usage, ev.usage] };
    case "done":
      return {
        ...state,
        running: false,
        done: {
          answerable: ev.answerable,
          confidence: ev.confidence,
          llm_calls_used: ev.llm_calls_used,
          actual_cost_usd: ev.actual_cost_usd,
          shadow_cost_usd: ev.shadow_cost_usd,
          cache_hit: ev.cache_hit,
          total_ms: ev.total_ms
        }
      };
    case "error":
      return {
        ...state,
        running: false,
        error: {
          code: ev.code,
          message: ev.message,
          partial_answer: ev.partial_answer,
          retryable: ev.retryable
        }
      };
    default:
      return state;
  }
}
