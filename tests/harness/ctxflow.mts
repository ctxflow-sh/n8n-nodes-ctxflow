/** Readers of the public API of ctxflow, with bounded waits. */
import type { Score } from './ctxflow-admin.mts';
import type { OtlpSpan } from './proxy.mts';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CtxflowConfig } from './config.mts';

const TIMEOUT_MS = 20_000;
const INTERVAL_MS = 200;

export interface Conversation {
  ref: string;
  key: string | null;
  principalRef: string | null;
  turnCount: number;
}

export interface TurnSummary {
  ref: string;
  traceId: string;
  status: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
}

export interface ContextItem {
  rank: number;
  ref: string;
  hasContentHash: boolean;
  declaredSource: Record<string, unknown> | null;
}

export interface ToolCall {
  id: string;
  toolName: string;
  kind: string | null;
  status: string | null;
  contextItems: ContextItem[];
}

export interface Turn extends TurnSummary {
  principalRef: string | null;
  conversationKey: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** The step of the pipeline run that the turn is, when it comes from a workflow engine. */
  step: { runRef: string; stepName: string } | null;
  model: string | null;
  cost: {
    totalCalls: number;
    lines: {
      provider: string | null;
      model: string | null;
      calls: number;
      tokensIn: number;
      tokensOut: number;
    }[];
  } | null;
  toolCalls: ToolCall[];
}

interface Text {
  state: string;
  text: string | null;
}

export interface TurnText {
  storeText: boolean;
  prompt: Text;
  answer: Text;
  toolCalls: { toolCallId: string; input: Text; output: Text }[];
}

export interface TurnDetail {
  prompts: { name: string; version: number | null }[];
  scores: Score[];
}

export interface TraceSpan {
  ledgerSeq: number;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  status: string;
  startedAt: string;
  endedAt: string;
}

export interface Trace {
  spans: TraceSpan[];
  links: {
    turns: { ref: string }[];
    steps: { runRef: string }[];
  };
}

export interface PipelineStep {
  name: string;
  status: string;
  spanId: string;
  startedAt: string;
  endedAt: string;
  turns: { ref: string }[];
}

export interface PipelineRun {
  ref: string;
  name: string;
  status: string;
  stepCount: number;
  failedSteps: number;
  traceCount: number;
  steps: PipelineStep[];
}

export interface PipelineGraph {
  nodes: { name: string }[];
  edges: { from: string; to: string; kind: string }[];
}

/** Everything the suite reads about one turn. */
export interface FullTurn {
  turn: Turn;
  text: TurnText;
  spans: TraceSpan[];
}

export function ctxflowReader(config: CtxflowConfig) {
  async function get<T>(path: string): Promise<T> {
    const response = await fetch(
      `${config.url}/api/v1/environments/${config.environmentId}${path}`,
      { headers: { authorization: `Bearer ${config.readKey}` } },
    );
    if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
    return (await response.json()) as T;
  }

  async function poll<T>(what: string, read: () => Promise<T | undefined>): Promise<T> {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
      await sleep(INTERVAL_MS);
    }
  }

  async function findConversation(key: string): Promise<Conversation | undefined> {
    const page = await get<{ items: Conversation[] }>('/conversations?limit=100');
    return page.items.find((c) => c.key === key);
  }

  async function read(summary: TurnSummary): Promise<FullTurn> {
    const trace = await poll(`trace ${summary.traceId}`, async () => {
      const page = await get<{ items: { traceRef: string }[] }>(
        `/traces?traceId=${summary.traceId}`,
      );
      return page.items[0];
    });
    const [turn, text, detail] = await Promise.all([
      get<Turn>(`/turns/${summary.ref}`),
      get<TurnText>(`/turns/${summary.ref}/text`),
      get<{ spans: TraceSpan[] }>(`/traces/${trace.traceRef}`),
    ]);
    return { turn, text, spans: detail.spans };
  }

  return {
    findConversation,
    turnDetail: (turnRef: string) =>
      get<TurnDetail>(`/turns/${turnRef}`),
    /** A span as ctxflow stored it. */
    storedSpan: async (ledgerSeq: number) =>
      (await get<{ payload: { span: OtlpSpan } }>(`/ledger/events/${ledgerSeq}`)).payload.span,
    pipelineRun: (runRef: string) => get<PipelineRun>(`/pipelines/${encodeURIComponent(runRef)}`),
    pipelineGraph: (runRef: string) =>
      get<PipelineGraph>(`/pipelines/${encodeURIComponent(runRef)}/graph`),
    /** The newest pipeline runs. */
    pipelines: () => get<{ items: { ref: string; name: string | null }[] }>('/pipelines?limit=50'),
    /** Wait for the trace to hold at least `steps` steps of a pipeline run. */
    async trace(traceId: string, steps: number): Promise<Trace> {
      return poll(`trace ${traceId} with ${steps} steps`, async () => {
        const page = await get<{ items: { traceRef: string }[] }>(`/traces?traceId=${traceId}`);
        if (!page.items[0]) return undefined;
        const trace = await get<Trace>(`/traces/${page.items[0].traceRef}`);
        return trace.links.steps.length >= steps ? trace : undefined;
      });
    },
    /**
     * Wait for the trace to have the root that n8n exports and these spans. n8n sends its
     * spans in batches, and the root ends last.
     */
    async n8nTrace(traceId: string, spanIds: string[]): Promise<Trace> {
      return poll(`n8n trace ${traceId}`, async () => {
        const page = await get<{ items: { traceRef: string }[] }>(`/traces?traceId=${traceId}`);
        if (!page.items[0]) return undefined;
        const trace = await get<Trace>(`/traces/${page.items[0].traceRef}`);
        const complete =
          trace.spans.some((s) => s.name === 'workflow.execute') &&
          spanIds.every((id) => trace.spans.some((s) => s.spanId === id));
        return complete ? trace : undefined;
      });
    },
    /** Wait for the conversation to have `count` turns, then read all of them. */
    async turns(key: string, count: number): Promise<{ conversation: Conversation; turns: FullTurn[] }> {
      const conversation = await poll(`${count} turns in conversation ${key}`, async () => {
        const found = await findConversation(key);
        return found && found.turnCount >= count ? found : undefined;
      });
      const page = await get<{ items: TurnSummary[] }>(`/conversations/${conversation.ref}/turns`);
      return { conversation, turns: await Promise.all(page.items.map(read)) };
    },
  };
}
