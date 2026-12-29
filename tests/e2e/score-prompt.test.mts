/** Score > Create and Prompt > Get, end to end: a real n8n, a real ctxflow and stubs. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { required } from '../harness/config.mts';
import {
  assignmentProblems,
  failureProblems,
  fallbackProblems,
  keyProblems,
  LONG_NAME_REASON,
  promptedTurnProblems,
  refusedProblems,
  turnScoreProblems,
  WRONG_TYPE_REASON,
  type Assignment,
  type Entry,
  type Item,
} from '../harness/score-prompt-checks.mts';
import { startScorePromptSuite, type ScorePromptSuite } from '../harness/score-prompt-suite.mts';
import { answerOf } from '../harness/stub-model.mts';

let suite: ScorePromptSuite;

async function run(path: string, body: unknown): Promise<Item[]> {
  return (await suite.n8n.webhook(path, body)) as Item[];
}

/** The only turn of a conversation and its page in ctxflow, once it has these scores. */
async function turnOf(conversationId: string, scores = 0) {
  const { turns } = await suite.ctxflow.turns(conversationId, 1);
  const [full] = turns;
  assert.ok(full && turns.length === 1, 'exactly one turn');
  const deadline = Date.now() + 10_000;
  let detail = await suite.ctxflow.turnDetail(full.turn.ref);
  while (detail.scores.length < scores && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    detail = await suite.ctxflow.turnDetail(full.turn.ref);
  }
  return { full, detail };
}

describe('Score and Prompt', () => {
  before(async () => {
    suite = await startScorePromptSuite({
      binary: required('CTXFLOW_TEST_N8N_BIN'),
      packageDir: required('CTXFLOW_TEST_PACKAGE_DIR'),
    });
  });

  after(async () => {
    await suite?.stop();
  });

  test('SPA-1 the scores of the three value types are on the recorded turn', async () => {
    const { names, admin } = suite;
    await admin.createScoreField(names.number, 'number');
    await admin.createScoreField(names.like, 'like');
    await admin.createScoreField(names.text, 'text');
    const conversationId = `test-${randomUUID()}`;
    const items = await run(suite.workflows.scores.path, { q: 'Item #71?', conversationId });
    const { full, detail } = await turnOf(conversationId, 3);
    const spanId = full.turn.ref.split('-').at(-1)!;
    assert.deepEqual(
      turnScoreProblems(
        detail,
        spanId,
        [
          {
            field: names.number,
            valueType: 'number',
            value: 0.75,
            comment: 'Good enough',
            source: 'end_user',
            author: 'user-7',
          },
          { field: names.like, valueType: 'like', value: false, comment: null, source: 'api' },
          { field: names.text, valueType: 'text', value: 'Asked again', comment: null, source: 'end_user' },
        ],
        items,
        answerOf(71),
      ),
      [],
    );
  });

  test('SPA-2 a refused score fails its item with the reason and the others are stored', async () => {
    const { admin, config, n8n, names, workflows } = suite;
    const known = `known-${names.run}`;
    const liked = `liked-${names.run}`;
    await admin.createScoreField(known, 'number');
    await admin.createScoreField(liked, 'like');
    // ctxflow creates a field of an unknown name, so the field that does not exist has a name
    // that it cannot create.
    const entries = (): Entry[] =>
      [
        { field: known },
        { field: `missing-${names.run}-${'x'.repeat(80)}`, reason: LONG_NAME_REASON },
        { field: liked, reason: WRONG_TYPE_REASON },
        { field: known },
      ].map((entry, n) => ({ n, ...entry, ctxflow: { traceId: randomBytes(16).toString('hex') } }));
    const body = (list: Entry[]) => ({ items: list.map(({ reason: _, ...item }) => item) });

    const continued = entries();
    const items = await run(workflows.refusedContinue.path, body(continued));
    const stored = await Promise.all(continued.map((e) => admin.scores(e.ctxflow.traceId)));
    const carried = await n8n.lastExecution(workflows.refusedContinue.id);

    const response = await run(workflows.refusedStop.path, body(entries())).then(
      (out) => `the workflow ended well: ${JSON.stringify(out)}`,
      (error: unknown) => String(error),
    );
    const failed = await n8n.lastExecution(workflows.refusedStop.id);

    assert.deepEqual(
      [
        ...refusedProblems(continued, items, stored, 0.5),
        ...failureProblems(failed, 'Score', new RegExp(`${LONG_NAME_REASON}|${WRONG_TYPE_REASON}`)),
        ...keyProblems(config.ingestKey, {
          'the items': JSON.stringify(items),
          'the execution that went on': carried.raw,
          'the response of the failed workflow': response,
          'the failed execution': failed.raw,
        }),
      ],
      [],
    );
  });

  test('SPA-3 the agent uses the published prompt and ctxflow shows its version on the calls', async () => {
    const { admin, model, names, workflows, ctxflow } = suite;
    const version = await admin.publishPrompt(names.prompt, [
      'Old support of {{ product }}.',
      'You support {{ product }}. Name {{product}} in each answer.',
    ]);
    const conversationId = `test-${randomUUID()}`;
    const product = `Kettle ${names.run}`;
    const q = `Is there a warranty for item #82 of ${names.run}?`;
    await run(workflows.prompted.path, { q, conversationId, product });
    const { full, detail } = await turnOf(conversationId);
    const stored = await Promise.all(full.spans.map((s) => ctxflow.storedSpan(s.ledgerSeq)));
    const systemMessages = model.chats
      .filter((chat) => JSON.stringify(chat.messages).includes(q))
      .map((chat) => String(chat.messages?.find((m) => m.role === 'system')?.content));
    assert.deepEqual(
      promptedTurnProblems(
        {
          name: names.prompt,
          version,
          rendered: `You support ${product}. Name ${product} in each answer.`,
        },
        systemMessages,
        detail,
        stored,
      ),
      [],
    );
  });

  test('SPA-4 the assignment vectors of the SDKs give the same versions', async () => {
    const file = new URL('../fixtures/prompt-assignment.json', import.meta.url);
    const cases = (JSON.parse(await readFile(file, 'utf8')) as { assignment: Assignment[] }).assignment;
    assert.equal(cases.length, 26);
    const inputs = cases.map((vector, i) => {
      const name = `case-${i}-${suite.names.run}`;
      suite.stubbed.set(name, vector);
      return { name, key: vector.key };
    });
    const items = await run(suite.workflows.vectors.path, { cases: inputs });
    assert.deepEqual(assignmentProblems(cases, inputs, items), []);
  });

  test('SPA-5 ctxflow down: the fallback with a warning, and a clear error without it', async () => {
    const { config, n8n, names, workflows } = suite;
    const body = { product: 'Kettle' };
    const items = await run(workflows.fallback.path, body);
    const response = await run(workflows.noFallback.path, body).then(
      (out) => `the workflow ended well: ${JSON.stringify(out)}`,
      (error: unknown) => String(error),
    );
    const failed = await n8n.lastExecution(workflows.noFallback.id);
    assert.deepEqual(
      [
        ...fallbackProblems(items, names.prompt, 'Fallback for Kettle.', body),
        ...failureProblems(failed, 'Prompt', /ctxflow|prompt/i),
        ...keyProblems(config.ingestKey, {
          'the items': JSON.stringify(items),
          'the response of the failed workflow': response,
          'the failed execution': failed.raw,
        }),
      ],
      [],
    );
  });
});
