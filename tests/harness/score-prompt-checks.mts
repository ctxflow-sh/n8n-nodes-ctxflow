/**
 * What is wrong in what the Score and Prompt operations did. Each check gives the list of
 * what is wrong, so that a test shows all of it at once.
 */
import { isDeepStrictEqual } from 'node:util';
import type { Score } from './ctxflow-admin.mts';
import type { TurnDetail } from './ctxflow.mts';
import type { Execution } from './n8n.mts';
import { attribute, type OtlpSpan } from './proxy.mts';

export type Item = Record<string, unknown> & { ctxflow?: Record<string, unknown>; error?: unknown };

/** The reasons that ctxflow gives for the two entries of SPA-2 that it refuses. */
export const LONG_NAME_REASON = 'expected length <= 80';
export const WRONG_TYPE_REASON = 'takes a like value';

/** The key must be in none of these texts. */
export function keyProblems(key: string, places: Record<string, string>): string[] {
  return Object.entries(places)
    .filter(([, text]) => text.includes(key))
    .map(([place]) => `the key is in ${place}`);
}

export interface ShownScore {
  field: string;
  valueType: 'number' | 'like' | 'text';
  value: number | boolean | string;
  comment: string | null;
  source: string;
  author?: string;
}

/**
 * SPA-1: the turn shows these scores, on its span, and the item still has all of the
 * `ctxflow` of Turn > Record.
 */
export function turnScoreProblems(
  detail: TurnDetail,
  spanId: string,
  expected: ShownScore[],
  items: Item[],
  output: string,
): string[] {
  const wrong: string[] = [];
  if (detail.scores.length !== expected.length) {
    wrong.push(`the turn shows ${detail.scores.length} scores, not ${expected.length}`);
  }
  for (const want of expected) {
    const score = detail.scores.find((s) => s.field === want.field);
    if (!score) {
      wrong.push(`the turn has no score of ${want.field}`);
      continue;
    }
    const shown: ShownScore = {
      field: score.field,
      valueType: score.valueType,
      value: score[score.valueType] as ShownScore['value'],
      comment: score.comment,
      source: score.source,
      ...(want.author === undefined ? {} : { author: score.author }),
    };
    if (!isDeepStrictEqual(shown, want)) wrong.push(`the turn shows ${JSON.stringify(shown)}`);
    if (score.spanId !== spanId) wrong.push(`the score of ${want.field} is not on the span of the turn`);
  }

  const [item] = items;
  const mark = item?.ctxflow;
  const last = expected.at(-1)?.field;
  if (items.length !== 1 || item?.output !== output) wrong.push(`the item changed: ${JSON.stringify(items)}`);
  if (mark?.spanId !== spanId || mark.sent !== true || !/^[0-9a-f]{32}$/.test(String(mark.traceId))) {
    wrong.push(`the item lost the ids of the turn: ${JSON.stringify(mark)}`);
  }
  if (!isDeepStrictEqual(mark?.score, { field: last, sent: true })) {
    wrong.push(`ctxflow.score is ${JSON.stringify(mark?.score)}`);
  }
  return wrong;
}

export interface Entry {
  n: number;
  field: string;
  ctxflow: { traceId: string };
  /** Why ctxflow refuses it; left out when it stores it. */
  reason?: string;
}

/** SPA-2 with On Error = continue: each refused entry fails its item; the others are stored. */
export function refusedProblems(entries: Entry[], items: Item[], stored: Score[][], value: number): string[] {
  if (items.length !== entries.length) return [`${items.length} items came out, not ${entries.length}`];
  const wrong: string[] = [];
  entries.forEach(({ reason, ...input }, i) => {
    const item = items[i]!;
    const scores = (stored[i] ?? []).map((s) => [s.field, s.number]);
    const label = `item ${input.n}`;
    if (reason === undefined) {
      const expected = { ...input, ctxflow: { ...input.ctxflow, score: { field: input.field, sent: true } } };
      if (!isDeepStrictEqual(item, expected)) wrong.push(`${label} is ${JSON.stringify(item)}`);
      if (!isDeepStrictEqual(scores, [[input.field, value]])) {
        wrong.push(`ctxflow has ${JSON.stringify(scores)} for ${label}`);
      }
    } else {
      if (!JSON.stringify(item.error ?? '').includes(reason)) {
        wrong.push(`${label} has no error with the reason: ${JSON.stringify(item)}`);
      }
      if (scores.length) wrong.push(`ctxflow stored ${JSON.stringify(scores)} for ${label}`);
    }
  });
  return wrong;
}

/** An execution that failed in this node, with an error that says what the pattern asks. */
export function failureProblems(execution: Execution, nodeName: string, says: RegExp): string[] {
  const wrong: string[] = [];
  if (execution.status !== 'error') wrong.push(`the execution is ${execution.status}`);
  if (execution.failedNode !== nodeName) wrong.push(`the workflow failed in ${execution.failedNode}`);
  if (!says.test(execution.error)) wrong.push(`the error is: ${execution.error || 'none'}`);
  return wrong;
}

export interface UsedPrompt {
  name: string;
  version: number;
  /** The text of the published version with its variables replaced. */
  rendered: string;
}

/**
 * SPA-3: the model got the rendered text, and the turn span and the two model calls of the
 * turn have the name and the version, as ctxflow stored them.
 */
export function promptedTurnProblems(
  prompt: UsedPrompt,
  systemMessages: string[],
  detail: TurnDetail,
  stored: OtlpSpan[],
): string[] {
  const wrong: string[] = [];
  if (systemMessages.length !== 2) wrong.push(`the model was called ${systemMessages.length} times, not 2`);
  for (const message of systemMessages) {
    if (!message.includes(prompt.rendered) || message.includes('{{')) {
      wrong.push(`the model received the system message: ${message}`);
    }
  }
  const { name, version } = prompt;
  if (!isDeepStrictEqual(detail.prompts, [{ name, version }])) {
    wrong.push(`the turn shows the prompts ${JSON.stringify(detail.prompts)}`);
  }
  const calls = stored.filter((s) => attribute(s, 'ctxflow.llm.operation') === 'chat');
  const turns = stored.filter((s) => attribute(s, 'ctxflow.agent.operation') !== undefined);
  if (calls.length !== 2 || turns.length !== 1) {
    wrong.push(`ctxflow has ${turns.length} turn spans and ${calls.length} model calls, not 1 and 2`);
  }
  for (const span of [...turns, ...calls]) {
    const has = [attribute(span, 'ctxflow.prompt.name'), attribute(span, 'ctxflow.prompt.version')];
    const integer = span.attributes?.find((a) => a.key === 'ctxflow.prompt.version')?.value.intValue;
    if (has[0] !== name || has[1] !== String(version) || integer === undefined) {
      wrong.push(`${span.name} has the prompt ${JSON.stringify(has)}${integer === undefined ? ', no integer' : ''}`);
    }
  }
  return [...new Set(wrong)];
}

export interface Assignment {
  name: string;
  seed: string;
  key: string;
  variants: { version: number; weight: number }[];
  version: number;
}

/** The text that the stub server gives for a version. */
export const variantText = (version: number) => `Text of version ${version}`;

/** SPA-4: each item gets the version of its vector. `inputs[i]` is the item of `cases[i]`. */
export function assignmentProblems(
  cases: Assignment[],
  inputs: { name: string; key: string }[],
  items: Item[],
): string[] {
  if (items.length !== cases.length) return [`${items.length} items came out, not ${cases.length}`];
  return cases.flatMap((vector, i) => {
    const { ctxflow, ...rest } = items[i]!;
    const input = inputs[i]!;
    const prompt = { name: input.name, version: vector.version, text: variantText(vector.version) };
    if (isDeepStrictEqual(rest, input) && isDeepStrictEqual(ctxflow, { prompt })) return [];
    return [`${vector.name}: expected version ${vector.version}, got ${JSON.stringify(items[i])}`];
  });
}

/** SPA-5 with a fallback: the fallback, version null and a warning; the item is as it came. */
export function fallbackProblems(items: Item[], name: string, text: string, body: object): string[] {
  const [item] = items;
  if (items.length !== 1 || !item) return [`${items.length} items came out, not 1`];
  const wrong: string[] = [];
  if (!isDeepStrictEqual(item.body, body)) wrong.push(`the item lost its data: ${JSON.stringify(item.body)}`);
  if (!isDeepStrictEqual(item.ctxflow?.prompt, { name, version: null, text })) {
    wrong.push(`ctxflow.prompt is ${JSON.stringify(item.ctxflow?.prompt)}`);
  }
  if (typeof item.ctxflow?.warning !== 'string' || item.ctxflow.warning === '') wrong.push('there is no warning');
  return wrong;
}
