/** A workflow as a pipeline run, end to end: a real n8n, a real ctxflow and a stub model. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { required } from '../harness/config.mts';
import {
  agentProblems,
  branchProblems,
  failingProblems,
  loopProblems,
  readExecution,
  type Item,
} from '../harness/pipeline-checks.mts';
import { startWorkflowSuite, type WorkflowSuite } from '../harness/workflow-suite.mts';

let suite: WorkflowSuite;

function conversation(): string {
  return `test-${randomUUID()}`;
}

function question(tag: number): string {
  return `How long is the warranty of item #${tag}?`;
}

async function run(path: string, body: unknown): Promise<Item[]> {
  const items = (await suite.n8n.webhook(path, body)) as Item[];
  for (const item of items) assert.ok(item.ctxflow, `${path}: the item has no json.ctxflow`);
  return items;
}

/** What the node sent for the execution of these items, and what ctxflow shows of it. */
async function execution(items: Item[], workflowName: string) {
  const [item] = items;
  assert.ok(item?.ctxflow.traceId, `nothing was sent: ${item?.ctxflow.warning}`);
  return readExecution(suite, item.ctxflow.traceId, workflowName);
}

/** The turn of a conversation, which must have exactly one. */
async function turnOf(conversationId: string) {
  const { conversation: found, turns } = await suite.ctxflow.turns(conversationId, 1);
  assert.equal(found.turnCount, 1, `turns of the conversation ${conversationId}`);
  const [turn] = turns;
  assert.ok(turn && turns.length === 1, 'exactly one turn');
  return turn;
}

describe('Workflow as a pipeline run', () => {
  before(async () => {
    suite = await startWorkflowSuite({
      binary: required('CTXFLOW_TEST_N8N_BIN'),
      packageDir: required('CTXFLOW_TEST_PACKAGE_DIR'),
    });
  });

  after(async () => {
    await suite?.stop();
  });

  test('WFA-1 a workflow without an agent is one run with a step for each node that ran', async () => {
    const { name } = suite.workflows.branch;
    const input = [1, 2].map((n) => ({ n, vip: true, text: `SENTINEL-TEXT-${n}` }));
    const items = await run(name, { items: input });
    const seen = await execution(items, name);
    assert.deepEqual(branchProblems(seen, items, input, suite.workflows.branch), []);
  });

  test('WFA-2 Turn > Record with the steps puts the turn inside the step of the agent', async () => {
    const { name } = suite.workflows.agent;
    const conversationId = conversation();
    const items = await run(name, { q: question(46), conversationId });
    const seen = await execution(items, name);
    const asked = { tag: 46, q: question(46), full: await turnOf(conversationId) };
    assert.deepEqual(agentProblems(seen, items, asked, suite.workflows.agent), []);
  });

  test('WFA-3 a loop with ctxflow inside is one run, no step twice, and a turn for each item', async () => {
    const { name } = suite.workflows.loop;
    const inputs = [57, 68].map((tag) => ({ tag, q: question(tag), conversationId: conversation() }));
    const items = await run(name, { items: inputs });
    const seen = await execution(items, name);
    const asked = await Promise.all(
      inputs.map(async ({ tag, q, conversationId }) => ({ tag, q, full: await turnOf(conversationId) })),
    );
    assert.deepEqual(loopProblems(seen, items, asked, suite.workflows.loop), []);
  });

  test('WFA-4 a node that fails and goes on is a failed step, without its message', async () => {
    const { name } = suite.workflows.failing;
    const input = { text: 'SENTINEL-TEXT' };
    const items = await run(name, input);
    const seen = await execution(items, name);
    assert.deepEqual(failingProblems(seen, items, input, suite.workflows.failing), []);
  });
});
