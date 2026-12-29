/** Turn > Link, end to end: an n8n that exports its traces to a real ctxflow, and a stub model. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { required } from '../harness/config.mts';
import { startLinkSuite, type LinkSuite } from '../harness/link-suite.mts';
import type { N8n } from '../harness/n8n.mts';
import { answerOf, MODEL, RESPONSE_SUFFIX, usageOf } from '../harness/stub-model.mts';

interface Mark {
  traceId?: string;
  spanId?: string;
  sent: boolean;
  warning?: string;
}

type Item = Record<string, unknown> & { ctxflow: Mark };

let suite: LinkSuite;

function conversation(): string {
  return `test-${randomUUID()}`;
}

function question(tag: number): string {
  return `How long is the warranty of item #${tag}?`;
}

async function run(n8n: N8n, path: string, body: unknown): Promise<Item[]> {
  const items = (await n8n.webhook(path, body)) as Item[];
  for (const item of items) assert.ok(item.ctxflow, `${path}: the item has no json.ctxflow`);
  return items;
}

function only<T>(values: T[], what: string): T {
  assert.equal(values.length, 1, `exactly one ${what}`);
  return values[0] as T;
}

/** The item went on unchanged and was linked: give the ids. */
function assertLinked(item: Item, tag: number): { traceId: string; spanId: string } {
  const { ctxflow, ...rest } = item;
  assert.deepEqual(rest, { output: answerOf(tag) });
  assert.equal(ctxflow.sent, true, `warning: ${ctxflow.warning}`);
  assert.equal('warning' in ctxflow, false, `warning: ${ctxflow.warning}`);
  assert.match(ctxflow.traceId ?? '', /^[0-9a-f]{32}$/);
  assert.match(ctxflow.spanId ?? '', /^[0-9a-f]{16}$/);
  return { traceId: ctxflow.traceId as string, spanId: ctxflow.spanId as string };
}

/** The item went on unchanged, with no ids and a warning. */
function assertNotSent(item: Item, tag: number): string {
  const { ctxflow, ...rest } = item;
  assert.deepEqual(rest, { output: answerOf(tag) });
  assert.equal(ctxflow.sent, false);
  assert.equal(ctxflow.traceId, undefined);
  assert.equal(ctxflow.spanId, undefined);
  assert.ok(ctxflow.warning, 'a warning that says why');
  return ctxflow.warning;
}

/** The one turn of the conversation, with the user and the tokens of the item with this tag. */
async function assertTurn(key: string, user: string, tag: number, traceId: string) {
  const { conversation: found, turns } = await suite.ctxflow.turns(key, 1);
  assert.equal(found.turnCount, 1);
  assert.equal(found.principalRef, user);
  const { turn } = only(turns, `turn of #${tag}`);
  assert.equal(turn.principalRef, user);
  assert.equal(turn.traceId, traceId);
  // The native turn is the step of the agent node, with what its trace has.
  assert.equal(turn.step?.stepName, 'AI Agent');
  assert.equal(turn.status, 'ok');
  const usage = usageOf(MODEL, tag);
  assert.equal(turn.tokensIn, usage.tools.input + usage.answer.input);
  assert.equal(turn.tokensOut, usage.tools.output + usage.answer.output);
  assert.equal(turn.model, `${MODEL}${RESPONSE_SUFFIX}`);
  assert.deepEqual(turn.toolCalls.map((c) => c.toolName), ['Calculator']);
  return turn;
}

describe('Turn > Link', () => {
  before(async () => {
    suite = await startLinkSuite({
      binary: required('CTXFLOW_TEST_N8N_BIN'),
      packageDir: required('CTXFLOW_TEST_PACKAGE_DIR'),
    });
  });

  after(async () => {
    await suite?.stop();
  });

  test('LINK-1 the native turn gets the conversation and the user, and nothing is added', async () => {
    const id = conversation();
    const items = await run(suite.exporting, 'link-one', { q: question(3), conversationId: id });
    const { traceId, spanId } = assertLinked(only(items, 'item'), 3);
    const trace = await suite.ctxflow.n8nTrace(traceId, [spanId]);
    const turn = await assertTurn(id, 'user-42', 3, traceId);
    // No turn more in the trace, and one pipeline run whose steps are the nodes.
    assert.deepEqual(only(trace.links.turns, 'turn in the trace').ref, turn.ref);
    const runRef = only([...new Set(trace.links.steps.map((s) => s.runRef))], 'pipeline run');
    const pipeline = await suite.ctxflow.pipelineRun(runRef);
    assert.equal(pipeline.traceCount, 1);
    assert.deepEqual(pipeline.steps.map((s) => s.name), ['Webhook', 'AI Agent', 'ctxflow']);
    assert.equal(pipeline.stepCount, 3);
  });

  test('LINK-2 a loop of two items links each native turn to its conversation and user', async () => {
    const inputs = [12, 23].map((tag) => ({
      tag,
      q: question(tag),
      conversationId: conversation(),
      userId: `user-${tag}`,
    }));
    const items = await run(suite.exporting, 'link-loop', { items: inputs });
    assert.equal(items.length, 2);
    const marks = inputs.map(({ tag }) =>
      assertLinked(only(items.filter((i) => i.output === answerOf(tag)), `item of #${tag}`), tag),
    );
    const traceId = only([...new Set(marks.map((m) => m.traceId))], 'trace of the execution');
    assert.notEqual(marks[0]?.spanId, marks[1]?.spanId);
    const trace = await suite.ctxflow.n8nTrace(traceId, marks.map((m) => m.spanId));
    const turns = [];
    for (const input of inputs) {
      turns.push(await assertTurn(input.conversationId, input.userId, input.tag, traceId));
    }
    assert.deepEqual(trace.links.turns.map((t) => t.ref).sort(), turns.map((t) => t.ref).sort());
  });

  test('LINK-3 one agent run with two conversations links nothing and warns each item', async () => {
    const inputs = [34, 45].map((tag) => ({ tag, q: question(tag), conversationId: conversation() }));
    const sends = suite.sends();
    const items = await run(suite.exporting, 'link-many', { items: inputs });
    assert.equal(items.length, 2);
    for (const { tag } of inputs) {
      const item = only(items.filter((i) => i.output === answerOf(tag)), `item of #${tag}`);
      assert.match(assertNotSent(item, tag), /loop/i, 'the warning says to loop over the items');
    }
    assert.equal(suite.sends(), sends, 'nothing is sent to /v1/traces');
    for (const { conversationId } of inputs) {
      assert.equal(await suite.ctxflow.findConversation(conversationId), undefined);
    }
  });

  test('LINK-4 n8n without OpenTelemetry sends nothing and says that no trace is exported', async () => {
    const id = conversation();
    const sends = suite.sends();
    const items = await run(suite.silent, 'link-silent', { q: question(56), conversationId: id });
    const warning = assertNotSent(only(items, 'item'), 56);
    assert.match(warning, /export/i);
    assert.match(warning, /trace/i);
    assert.equal(suite.sends(), sends, 'nothing is sent to /v1/traces');
    assert.equal(await suite.ctxflow.findConversation(id), undefined);
  });
});
