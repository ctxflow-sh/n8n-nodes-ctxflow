/**
 * What is wrong in one execution that was recorded as a pipeline run. Each check gives the
 * list of what is wrong, so that a test shows all of it at once.
 */
import { isDeepStrictEqual } from 'node:util';
import type { FullTurn, PipelineRun, PipelineStep, ctxflowReader } from './ctxflow.mts';
import { attribute, type OtlpSpan, type RecordingProxy } from './proxy.mts';
import { answerOf, CALCULATOR_OFFSET, MODEL, RESPONSE_SUFFIX, usageOf } from './stub-model.mts';

export interface Mark {
  traceId?: string;
  spanId?: string;
  sent: boolean;
  warning?: string;
}

export type Item = Record<string, unknown> & { ctxflow: Mark };

/** One execution: what the node sent for it and what ctxflow shows of it. */
export interface Execution {
  requests: string[];
  spans: OtlpSpan[];
  /** The pipeline runs that the trace belongs to. */
  runRefs: string[];
  run: PipelineRun | undefined;
  /** `from>to` of the data edges of the graph of the run. */
  edges: string[];
  /** The refs of the newest runs with the name of the workflow. */
  listed: string[];
  /** The turns of the trace, as ctxflow links them. */
  turnRefs: string[];
}

const isStep = (span: OtlpSpan) => attribute(span, 'ctxflow.step.name') !== undefined;

export async function readExecution(
  sources: { proxy: RecordingProxy; ctxflow: ReturnType<typeof ctxflowReader> },
  traceId: string,
  workflowName: string,
): Promise<Execution> {
  const { proxy, ctxflow } = sources;
  const spans = proxy.spansOf(traceId);
  const trace = await ctxflow.trace(traceId, new Set(spans.filter(isStep).map((s) => s.spanId)).size);
  const runRefs = [...new Set(trace.links.steps.map((s) => s.runRef))];
  const [run, graph] = runRefs[0]
    ? await Promise.all([ctxflow.pipelineRun(runRefs[0]), ctxflow.pipelineGraph(runRefs[0])])
    : [undefined, undefined];
  const { items } = await ctxflow.pipelines();
  return {
    requests: proxy.rawOf(traceId),
    spans,
    runRefs,
    run,
    edges: (graph?.edges ?? []).filter((e) => e.kind === 'data').map((e) => `${e.from}>${e.to}`),
    listed: items.filter((r) => r.name === workflowName).map((r) => r.ref),
    turnRefs: trace.links.turns.map((t) => t.ref),
  };
}

/** Every item goes on unchanged, sent and without warning, with the same trace. */
export function itemProblems(items: Item[], expected: Record<string, unknown>[]): string[] {
  const wrong: string[] = [];
  const rest = items.map(({ ctxflow: _, ...item }) => item);
  if (!isDeepStrictEqual(rest, expected)) wrong.push(`the items changed: ${JSON.stringify(rest)}`);
  for (const { ctxflow } of items) {
    if (ctxflow?.sent !== true) wrong.push(`an item was not sent: ${ctxflow?.warning}`);
    if (ctxflow?.warning !== undefined) wrong.push(`an item has a warning: ${ctxflow.warning}`);
    if (!/^[0-9a-f]{32}$/.test(ctxflow?.traceId ?? '')) wrong.push('an item has no traceId');
    if (!/^[0-9a-f]{16}$/.test(ctxflow?.spanId ?? '')) wrong.push('an item has no spanId');
  }
  if (new Set(items.map((i) => i.ctxflow?.traceId)).size !== 1) wrong.push('the items differ in trace');
  return [...new Set(wrong)];
}

export interface ExpectedRun {
  name: string;
  workflowId: string;
  /** One entry for each step, so a node that ran twice is there twice. */
  steps: string[];
  edges: string[];
  /** Steps that failed; every other one is ok. */
  failed?: string[];
}

export function runProblems(seen: Execution, expected: ExpectedRun): string[] {
  const { run } = seen;
  if (seen.runRefs.length !== 1 || !run) {
    return [`ctxflow shows ${seen.runRefs.length} pipeline runs for the execution, not 1`];
  }
  const wrong: string[] = [];
  const failed = expected.failed ?? [];
  if (!isDeepStrictEqual(seen.listed, [run.ref])) {
    wrong.push(`runs listed with the workflow name: ${seen.listed.join(', ') || 'none'}`);
  }
  if (run.name !== expected.name) wrong.push(`the run is named ${run.name}`);
  if (!run.ref.startsWith(`${expected.workflowId}:`)) {
    wrong.push(`the run ${run.ref} is not of the workflow ${expected.workflowId}`);
  }
  if (run.traceCount !== 1) wrong.push(`the run has ${run.traceCount} traces`);
  const names = run.steps.map((s) => s.name).sort();
  if (!isDeepStrictEqual(names, [...expected.steps].sort())) wrong.push(`the steps are ${names.join(', ')}`);
  if (run.stepCount !== expected.steps.length) wrong.push(`the run counts ${run.stepCount} steps`);
  if (new Set(run.steps.map((s) => s.spanId)).size !== run.steps.length) wrong.push('a step is there twice');
  for (const step of run.steps) {
    const status = failed.includes(step.name) ? 'failed' : 'ok';
    if (step.status !== status) wrong.push(`the step ${step.name} is ${step.status}, not ${status}`);
  }
  if (run.failedSteps !== failed.length) wrong.push(`the run counts ${run.failedSteps} failed steps`);
  if (failed.length === 0 && run.status !== 'ok') wrong.push(`the run is ${run.status}`);
  const edges = [...seen.edges].sort();
  if (!isDeepStrictEqual(edges, [...expected.edges].sort())) wrong.push(`the edges are ${edges.join(', ')}`);
  return wrong;
}

/** Texts of the items and errors, all marked with SENTINEL, stay in n8n. */
export function textProblems(seen: Execution): string[] {
  if (seen.requests.length === 0) return ['nothing was sent'];
  const found = seen.requests.join('').match(/SENTINEL[-A-Z0-9]*/g) ?? [];
  return [...new Set(found)].map((text) => `the request holds ${text}`);
}

/** The id of each item is the root span, which is named as the workflow and names the run. */
export function rootProblems(seen: Execution, items: Item[], name: string): string[] {
  const roots = seen.spans.filter((s) => !s.parentSpanId);
  const [root] = roots;
  if (!root || roots.length !== 1) return [`${roots.length} root spans were sent`];
  const wrong: string[] = [];
  if (root.name !== name) wrong.push(`the root is named ${root.name}`);
  if (items.some((i) => i.ctxflow.spanId !== root.spanId)) wrong.push('spanId is not the root span');
  if (attribute(root, 'ctxflow.pipeline.id') !== seen.run?.ref) wrong.push('the root does not name the run');
  return wrong;
}

export function failedStepProblems(seen: Execution, name: string): string[] {
  const span = seen.spans.find((s) => attribute(s, 'ctxflow.step.name') === name);
  if (!span) return [`no step ${name} was sent`];
  const wrong: string[] = [];
  if (span.status?.code !== 2) wrong.push(`${name} was not sent as an error`);
  if (span.status?.message) wrong.push(`${name} was sent with a message`);
  if (!/Error$/.test(String(attribute(span, 'error.type')))) {
    wrong.push(`${name} was sent with error.type ${String(attribute(span, 'error.type'))}`);
  }
  return wrong;
}

/** A step is sent once: a later request holds only the root and the steps after the last one. */
export function resentProblems(seen: Execution): string[] {
  const steps = seen.spans.filter(isStep);
  const twice = steps.filter((s, i) => steps.findIndex((o) => o.spanId === s.spanId) !== i);
  return twice.map((s) => `the step ${s.name} was sent twice`);
}

/**
 * The turn of the item with this tag is inside this step of the agent, and has what it has
 * without the option: its texts, its two model calls with their tokens and its tool call.
 */
export function turnProblems(seen: Execution, full: FullTurn, tag: number, question: string, step: PipelineStep | undefined): string[] {
  const wrong: string[] = [];
  const { turn, text } = full;
  const label = `turn #${tag}`;
  if (text.prompt.text !== question) wrong.push(`${label} shows the question ${text.prompt.text}`);
  if (text.answer.text !== answerOf(tag)) wrong.push(`${label} shows the answer ${text.answer.text}`);
  if (turn.status !== 'ok') wrong.push(`${label} is ${turn.status}`);

  const usage = usageOf(MODEL, tag);
  const lines = turn.cost?.lines ?? [];
  const [line] = lines;
  if (
    lines.length !== 1 ||
    line?.model !== `${MODEL}${RESPONSE_SUFFIX}` ||
    line.calls !== 2 ||
    line.tokensIn !== usage.tools.input + usage.answer.input ||
    line.tokensOut !== usage.tools.output + usage.answer.output
  ) {
    wrong.push(`${label} has the model calls ${JSON.stringify(lines.map((l) => [l.model, l.calls, l.tokensIn, l.tokensOut]))}`);
  }
  const calls = turn.toolCalls.map((call) => {
    const texts = text.toolCalls.find((c) => c.toolCallId === call.id);
    return { name: call.toolName, input: texts?.input.text ?? '', output: texts?.output.text ?? '' };
  });
  const [call] = calls;
  if (
    calls.length !== 1 ||
    call?.name !== 'Calculator' ||
    !call.input.includes(`${tag}+${CALCULATOR_OFFSET}`) ||
    !call.output.includes(`${CALCULATOR_OFFSET + tag}`)
  ) {
    wrong.push(`${label} has the tool calls ${JSON.stringify(calls)}`);
  }

  if (!step) return [...wrong, `${label} has no step of the agent`];
  if (!step.turns.some((t) => t.ref === turn.ref)) wrong.push(`${label} is not in the step of its agent run`);
  if (
    Date.parse(turn.startedAt ?? '') < Date.parse(step.startedAt) ||
    Date.parse(turn.endedAt ?? '') > Date.parse(step.endedAt)
  ) {
    wrong.push(`${label} is outside the time of its step`);
  }
  const sent = seen.spans.find((s) => `${s.traceId}-${s.spanId}` === turn.ref);
  if (sent?.parentSpanId !== step.spanId) wrong.push(`${label} was not sent as a child of its step`);
  return wrong;
}

/** The steps of one node, first run first. */
export function stepsOf(seen: Execution, name: string): PipelineStep[] {
  return (seen.run?.steps ?? [])
    .filter((s) => s.name === name)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

/** The trace holds these turns and no other, and each is in one step. */
export function turnCountProblems(seen: Execution, turns: number): string[] {
  const wrong: string[] = [];
  if (seen.turnRefs.length !== turns) wrong.push(`the trace has ${seen.turnRefs.length} turns, not ${turns}`);
  const inSteps = (seen.run?.steps ?? []).flatMap((s) => s.turns);
  if (inSteps.length !== turns) wrong.push(`the steps hold ${inSteps.length} turns, not ${turns}`);
  return wrong;
}

// What each criterion asks of one execution.

export interface Recorded {
  name: string;
  id: string;
}

/** WFA-1: the workflow of `branchWorkflow`, with these items, all `vip`. */
export function branchProblems(seen: Execution, items: Item[], input: object[], { name, id }: Recorded): string[] {
  const expected = [
    ...input.map((item) => ({ ...item, note: 'SENTINEL-VIP' })),
    ...input.map((item) => ({ ...item, audit: 'SENTINEL-AUDIT' })),
  ];
  return [
    ...itemProblems(items, expected),
    ...runProblems(seen, {
      name,
      workflowId: id,
      // `Standard` did not run, and ctxflow is not a step.
      steps: ['Webhook', 'Split', 'Check', 'Vip', 'Audit', 'Merge'],
      edges: ['Webhook>Split', 'Split>Check', 'Split>Audit', 'Check>Vip', 'Vip>Merge', 'Audit>Merge'],
    }),
    ...rootProblems(seen, items, name),
    ...textProblems(seen),
  ];
}

export interface AskedTurn {
  tag: number;
  q: string;
  full: FullTurn;
}

/** WFA-2: an agent with a tool and Turn > Record with the steps. */
export function agentProblems(seen: Execution, items: Item[], asked: AskedTurn, { name, id }: Recorded): string[] {
  return [
    ...itemProblems(items, [{ output: answerOf(asked.tag) }]),
    // The model and the tool are not steps.
    ...runProblems(seen, {
      name,
      workflowId: id,
      steps: ['Webhook', 'AI Agent'],
      edges: ['Webhook>AI Agent'],
    }),
    ...turnCountProblems(seen, 1),
    ...turnProblems(seen, asked.full, asked.tag, asked.q, stepsOf(seen, 'AI Agent')[0]),
  ];
}

/** WFA-3: a loop of two items with ctxflow inside; `asked` in the order of the iterations. */
export function loopProblems(seen: Execution, items: Item[], asked: AskedTurn[], { name, id }: Recorded): string[] {
  const agentSteps = stepsOf(seen, 'AI Agent');
  return [
    ...itemProblems(items, asked.map(({ tag }) => ({ output: answerOf(tag) }))),
    // The last run of the loop and `Done` come after the last ctxflow: they are not seen.
    ...runProblems(seen, {
      name,
      workflowId: id,
      steps: ['Webhook', 'Split', 'Loop', 'AI Agent', 'Loop', 'AI Agent'],
      // The node after ctxflow has as input the node before it.
      edges: ['Webhook>Split', 'Split>Loop', 'Loop>AI Agent', 'AI Agent>Loop'],
    }),
    ...resentProblems(seen),
    ...turnCountProblems(seen, 2),
    ...asked.flatMap(({ tag, q, full }, i) => turnProblems(seen, full, tag, q, agentSteps[i])),
  ];
}

/** WFA-4: the workflow of `failingWorkflow`. */
export function failingProblems(seen: Execution, items: Item[], input: object, { name, id }: Recorded): string[] {
  const unchanged = items.map(({ ctxflow: _, ...item }) => item);
  const [item] = unchanged;
  const wrong =
    unchanged.length === 1 && isDeepStrictEqual(item?.body, input) && item?.note === 'SENTINEL-BEFORE'
      ? []
      : [`the item lost its data: ${JSON.stringify(unchanged)}`];
  return [
    ...wrong,
    // What the other fields of the item are is up to n8n: only its mark is checked here.
    ...itemProblems(items, unchanged),
    ...runProblems(seen, {
      name,
      workflowId: id,
      steps: ['Webhook', 'Before', 'Fails', 'After'],
      edges: ['Webhook>Before', 'Before>Fails', 'Fails>After'],
      failed: ['Fails'],
    }),
    ...failedStepProblems(seen, 'Fails'),
    ...textProblems(seen),
  ];
}
