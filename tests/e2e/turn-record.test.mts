/** Turn > Record, end to end: a real n8n, a real ctxflow and a stub model. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { required } from '../harness/config.mts';
import type { FullTurn, ToolCall } from '../harness/ctxflow.mts';
import { attribute, type OtlpSpan } from '../harness/proxy.mts';
import { answerOf, CALCULATOR_OFFSET, MODEL, MODEL_DELAY_MS, RESPONSE_SUFFIX, SUB_MODEL, usageOf } from '../harness/stub-model.mts';
import {
  DOCUMENT_ID,
  DOCUMENT_TEXT,
  startSuite,
  textHashCases,
  WRONG_KEY,
  type Suite,
} from '../harness/suite.mts';

const USER = 'user-42';

interface Mark {
  traceId: string;
  spanId: string;
  sent: boolean;
  warning?: string;
}

type Item = Record<string, unknown> & { ctxflow: Mark };

let suite: Suite;

function conversation(): string {
  return `test-${randomUUID()}`;
}

/** A question with the tag that the stub model reads. */
function question(tag: number): string {
  return `SENTINEL-QUESTION how long is the warranty of item #${tag}?`;
}

async function run(path: string, body: unknown): Promise<Item[]> {
  const items = (await suite.n8n.webhook(path, body)) as Item[];
  for (const item of items) assert.ok(item.ctxflow, `${path}: the item has no json.ctxflow`);
  return items;
}

function only<T>(values: T[], what: string): T {
  assert.equal(values.length, 1, `exactly one ${what}`);
  return values[0] as T;
}

function toolCall(full: FullTurn, name: string): ToolCall & { input: string; output: string } {
  const call = only(full.turn.toolCalls.filter((c) => c.toolName === name), `call of ${name}`);
  const text = full.text.toolCalls.find((c) => c.toolCallId === call.id);
  return { ...call, input: text?.input.text ?? '', output: text?.output.text ?? '' };
}

/** The calculator call of the item with this tag, with its arguments and result. */
function assertCalculator(full: FullTurn, tag: number, name = 'Calculator'): void {
  const call = toolCall(full, name);
  assert.equal(call.kind, 'tool');
  assert.equal(call.status, 'ok');
  assert.ok(call.input.includes(`${tag}+${CALCULATOR_OFFSET}`), `arguments of ${name}: ${call.input}`);
  assert.ok(call.output.includes(`${CALCULATOR_OFFSET + tag}`), `result of ${name}: ${call.output}`);
}

/** The model calls of one model: how many, their provider and their exact tokens. */
function assertModelLine(full: FullTurn, model: string, tag: number): void {
  const usage = usageOf(model, tag);
  const line = only(
    (full.turn.cost?.lines ?? []).filter((l) => l.model === `${model}${RESPONSE_SUFFIX}`),
    `cost line of ${model}`,
  );
  assert.equal(line.provider, 'openai');
  assert.equal(line.calls, 2);
  assert.equal(line.tokensIn, usage.tools.input + usage.answer.input);
  assert.equal(line.tokensOut, usage.tools.output + usage.answer.output);
}

/** A model call span: `chat <model>`, or `chat` when no model is known. */
const isModelCall = (span: { name: string }) => span.name === 'chat' || span.name.startsWith('chat ');
const chats = (full: FullTurn) => full.spans.filter(isModelCall);
const nanos = (span: OtlpSpan) => ({
  start: BigInt(span.startTimeUnixNano),
  end: BigInt(span.endTimeUnixNano),
});

/** The model call spans as sent, first call first. */
function sentModelCalls(spans: OtlpSpan[]): OtlpSpan[] {
  return spans
    .filter(isModelCall)
    .sort((a, b) => Number(nanos(a).start - nanos(b).start));
}

/** What ctxflow shows and what was sent for the turn of one item of a loop. */
interface ItemTurn {
  tag: number;
  full: FullTurn;
  spans: OtlpSpan[];
  warning: string | undefined;
  /** An answer that ctxflow does not show as the item has it; every test asserts none. */
  answer: string[];
}

interface Asked {
  tag: number;
  q: string;
  conversationId: string;
  /** The model refuses after the tools: the item has no answer. */
  fails?: boolean;
}

/**
 * The turn of one item. It fails unless the item was sent and ctxflow shows one turn with
 * its question, so that what is checked next cannot pass because nothing was sent. A wrong
 * answer is reported with the rest of what is wrong in the turn, to show all of it at once.
 */
async function itemTurn(out: Item[], { tag, q, conversationId, fails }: Asked): Promise<ItemTurn> {
  const { conversation: found, turns } = await suite.ctxflow.turns(conversationId, 1);
  assert.equal(found.turnCount, 1, `turns of the conversation of #${tag}`);
  const full = only(turns, `turn of #${tag}`);
  const item = only(out.filter((i) => i.ctxflow.traceId === full.turn.traceId), `item of #${tag}`);
  assert.equal(item.ctxflow.sent, true, `item #${tag}: ${item.ctxflow.warning}`);
  assert.equal(item.output, fails ? undefined : answerOf(tag), `item of #${tag}`);
  assert.equal(full.text.prompt.text, q, `question of #${tag}`);
  const expected = fails ? null : answerOf(tag);
  const answer =
    full.text.answer.text === expected
      ? []
      : [`turn #${tag} shows the answer ${String(full.text.answer.text)}, not ${String(expected)}`];
  const spans = suite.proxy.spansOf(item.ctxflow.traceId);
  assert.ok(spans.some((s) => !s.parentSpanId), `the turn of #${tag} was sent`);
  return { tag, full, spans, warning: item.ctxflow.warning, answer };
}

/** Run a loop of items, each with its own conversation and texts, and read the turn of each. */
async function itemTurns(
  path: string,
  inputs: (Omit<Asked, 'conversationId'> & Record<string, unknown>)[],
): Promise<ItemTurn[]> {
  const items = inputs.map((input) => ({ ...input, conversationId: conversation() }));
  const out = await run(path, { items });
  assert.equal(out.length, items.length);
  return Promise.all(items.map((asked) => itemTurn(out, asked)));
}

/** The tool calls of a turn as ctxflow shows them: their arguments and results. */
function shownToolTexts(full: FullTurn): string[] {
  return full.turn.toolCalls.map((call) => {
    const text = full.text.toolCalls.find((c) => c.toolCallId === call.id);
    return `${text?.input.text ?? ''} ${text?.output.text ?? ''}`;
  });
}

/** What a turn holds of the items with the other tags, as sent and as ctxflow shows it. */
function foreignData({ tag, full, spans }: ItemTurn, tags: number[]): string[] {
  const wrong: string[] = [];
  const usage = usageOf(MODEL, tag);
  const ownTokens = [usage.tools.input, usage.answer.input];
  const sent = JSON.stringify(spans);
  for (const other of tags.filter((t) => t !== tag)) {
    for (const [what, text] of [
      ['tool argument', `${other}+${CALCULATOR_OFFSET}`],
      ['tool result', `${CALCULATOR_OFFSET + other}`],
      ['question or answer', `#${other}`],
    ] as const) {
      if (sent.includes(text)) wrong.push(`turn #${tag} was sent with a ${what} of #${other}`);
      if (shownToolTexts(full).some((shown) => shown.includes(text))) {
        wrong.push(`turn #${tag} shows a ${what} of #${other}`);
      }
    }
  }
  for (const call of sentModelCalls(spans)) {
    // A refused call has no tokens.
    const tokens = attribute(call, 'ctxflow.llm.tokens.input');
    if (tokens !== undefined && !ownTokens.includes(Number(tokens))) {
      wrong.push(`turn #${tag} was sent with a model call of ${String(tokens)} input tokens, not its own`);
    }
  }
  const shown = full.turn.tokensIn ?? 0;
  if (![0, ...ownTokens, usage.tools.input + usage.answer.input].includes(shown)) {
    wrong.push(`turn #${tag} shows ${shown} input tokens, not its own`);
  }
  return wrong;
}

/**
 * What a turn takes from an agent run although ctxflow cannot tell which run its item comes
 * from: it must have no model call, tool or status of any run, and a warning that says what to do.
 */
function uncertainTurn({ tag, full, spans, warning }: ItemTurn): string[] {
  const wrong: string[] = [];
  const calls = spans.filter((s) => s.parentSpanId);
  if (calls.length > 0) {
    wrong.push(`turn #${tag} was sent with ${calls.map((s) => s.name).join(', ')}`);
  }
  if (full.turn.toolCalls.length > 0) wrong.push(`turn #${tag} shows ${full.turn.toolCalls.length} tool calls`);
  if (spans.some((s) => s.status?.code === 2)) wrong.push(`turn #${tag} was sent with an error status`);
  if (full.turn.status === 'error') wrong.push(`turn #${tag} shows status error`);
  if (!warning) wrong.push(`turn #${tag} has no warning`);
  else if (!/\brun\b/i.test(warning) || !/after/i.test(warning)) {
    wrong.push(`turn #${tag}: the warning does not say what to do: ${warning}`);
  }
  return wrong;
}

/** The attribute names of the table of the spec, per kind of span. */
const AGENT_ATTRIBUTES = [
  'ctxflow.agent.operation',
  'ctxflow.agent.name',
  'ctxflow.conversation.id',
  'ctxflow.end_user.id',
  'input.value',
  'output.value',
  'n8n.workflow.id',
  'n8n.workflow.name',
  'n8n.execution.id',
];
const CHAT_ATTRIBUTES = [
  'ctxflow.llm.operation',
  'ctxflow.llm.model',
  'ctxflow.llm.provider',
  'ctxflow.llm.tokens.input',
  'ctxflow.llm.tokens.output',
  'input.value',
];
const TOOL_ATTRIBUTES = [
  'ctxflow.tool.kind',
  'ctxflow.tool.name',
  'ctxflow.tool.call_id',
  'input.value',
  'output.value',
];
/** A sub-agent has no conversation, user or ids of n8n of its own. */
const SUB_AGENT_ATTRIBUTES = [
  'ctxflow.agent.operation',
  'ctxflow.agent.name',
  'input.value',
  'output.value',
];
const RETRIEVAL_ATTRIBUTES = [
  ...TOOL_ATTRIBUTES,
  'ctxflow.retrieval.item_ids',
  'ctxflow.retrieval.item_hashes',
  'ctxflow.retrieval.item_metadata',
];

function assertAttributeNames(span: OtlpSpan, names: string[]): void {
  assert.deepEqual(
    (span.attributes ?? []).map((a) => a.key).sort(),
    [...names].sort(),
    `attributes of ${span.name}`,
  );
}

function assertInsideParents(spans: OtlpSpan[]): void {
  for (const span of spans) {
    if (!span.parentSpanId) continue;
    const parent = spans.find((s) => s.spanId === span.parentSpanId);
    assert.ok(parent, `the parent of ${span.name} is in the trace`);
    assert.ok(nanos(span).start >= nanos(parent).start, `${span.name} starts inside ${parent.name}`);
    assert.ok(nanos(span).end <= nanos(parent).end, `${span.name} ends inside ${parent.name}`);
  }
}

describe('Turn > Record', () => {
  before(async () => {
    suite = await startSuite({
      binary: required('CTXFLOW_TEST_N8N_BIN'),
      packageDir: required('CTXFLOW_TEST_PACKAGE_DIR'),
    });
  });

  after(async () => {
    await suite?.stop();
  });

  describe('one agent run with model, memory, calculator and vector store', () => {
    const id = conversation();
    let item: Item;
    let full: FullTurn;
    let turnCount: number;

    before(async () => {
      item = only(await run('chat', { q: question(1), conversationId: id }), 'item');
      const read = await suite.ctxflow.turns(id, 1);
      turnCount = read.conversation.turnCount;
      full = only(read.turns, 'turn');
      assert.equal(full.text.storeText, true, 'set "Store text" on in the project of the environment');
    });

    test('AC-1 one turn with conversation, user, question, answer and status ok', () => {
      assert.equal(turnCount, 1);
      assert.equal(full.turn.conversationKey, id);
      assert.equal(full.turn.principalRef, USER);
      assert.equal(full.turn.status, 'ok');
      assert.equal(full.text.prompt.text, question(1));
      assert.equal(full.text.answer.text, answerOf(1));
    });

    test('AC-1 two model calls with model, provider and exact tokens', () => {
      assert.equal(chats(full).length, 2);
      assert.equal(full.turn.cost?.totalCalls, 2);
      assertModelLine(full, MODEL, 1);
    });

    test('AC-1 each model call has its messages, its generation and its own tokens', () => {
      const calls = sentModelCalls(suite.proxy.spansOf(item.ctxflow.traceId));
      assert.equal(calls.length, 2);
      const [first, second] = calls as [OtlpSpan, OtlpSpan];
      const usage = usageOf(MODEL, 1);
      for (const [call, tokens] of [[first, usage.tools], [second, usage.answer]] as const) {
        assert.equal(attribute(call, 'ctxflow.llm.tokens.input'), String(tokens.input));
        assert.equal(attribute(call, 'ctxflow.llm.tokens.output'), String(tokens.output));
        const messages = String(attribute(call, 'input.value'));
        assert.ok(messages.includes('You are support.'), `system message in: ${messages}`);
        assert.ok(messages.includes(question(1)), `question in: ${messages}`);
      }
      assert.ok(!String(attribute(first, 'input.value')).includes(DOCUMENT_TEXT));
      const messages = String(attribute(second, 'input.value'));
      assert.ok(messages.includes(DOCUMENT_TEXT), `retrieved document in: ${messages}`);
      assert.ok(messages.includes(`${CALCULATOR_OFFSET + 1}`), `calculator result in: ${messages}`);
      // The first generation only asks for tools: it has no text.
      assert.equal(attribute(first, 'output.value'), undefined);
      assert.equal(attribute(second, 'output.value'), answerOf(1));
    });

    test('AC-1 each span has the attributes of the spec and no other', () => {
      const spans = suite.proxy.spansOf(item.ctxflow.traceId);
      assert.equal(spans.length, 5);
      const span = (name: string) => only(spans.filter((s) => s.name === name), `span ${name}`);
      assertAttributeNames(span('invoke_agent AI Agent'), AGENT_ATTRIBUTES);
      assertAttributeNames(span('execute_tool Calculator'), TOOL_ATTRIBUTES);
      assertAttributeNames(span('execute_tool Policy_KB'), RETRIEVAL_ATTRIBUTES);
      const [first, second] = sentModelCalls(spans) as [OtlpSpan, OtlpSpan];
      assertAttributeNames(first, CHAT_ATTRIBUTES);
      assertAttributeNames(second, [...CHAT_ATTRIBUTES, 'output.value']);
    });

    test('AC-1 the calculator call with arguments and result, and one retrieval with the document id', () => {
      assert.equal(full.turn.toolCalls.length, 2);
      assertCalculator(full, 1);
      const retrieval = toolCall(full, 'Policy_KB');
      assert.equal(retrieval.kind, 'retrieval');
      assert.equal(retrieval.status, 'ok');
      const document = only(retrieval.contextItems, 'retrieved document');
      assert.equal(document.ref, DOCUMENT_ID);
      assert.equal(document.hasContentHash, true);
      assert.deepEqual(document.declaredSource, { 'ctxflow.source_id': DOCUMENT_ID });
    });

    test('AC-2 the turn starts at the first call and holds the times of all its children', () => {
      const spans = suite.proxy.spansOf(item.ctxflow.traceId);
      const root = only(spans.filter((s) => !s.parentSpanId), 'root span');
      assertInsideParents(spans);
      const models = sentModelCalls(spans);
      assert.equal(models.length, 2);
      assert.ok(nanos(root).start <= nanos(models[0] as OtlpSpan).start);
      // Both model answers take time, so a turn of only the last part of the agent is shorter.
      assert.ok(nanos(root).end - nanos(root).start >= BigInt(2 * MODEL_DELAY_MS) * 1_000_000n);
      // The same in what the user reads.
      const started = Date.parse(full.turn.startedAt ?? '');
      const ended = Date.parse(full.turn.endedAt ?? '');
      for (const span of full.spans) {
        assert.ok(Date.parse(span.startedAt) >= started, `${span.name} starts inside the turn`);
        assert.ok(Date.parse(span.endedAt) <= ended, `${span.name} ends inside the turn`);
      }
      assert.ok(ended - started >= 2 * MODEL_DELAY_MS);
    });

    test('AC-3 the item goes on unchanged, with the ids that ctxflow shows', () => {
      const { ctxflow, ...rest } = item;
      assert.deepEqual(rest, { output: answerOf(1) });
      assert.equal(ctxflow.sent, true);
      assert.equal('warning' in ctxflow, false, `warning: ${ctxflow.warning}`);
      assert.match(ctxflow.traceId, /^[0-9a-f]{32}$/);
      assert.match(ctxflow.spanId, /^[0-9a-f]{16}$/);
      assert.equal(full.turn.traceId, ctxflow.traceId);
      const root = only(full.spans.filter((s) => !s.parentSpanId), 'root span');
      assert.equal(root.spanId, ctxflow.spanId);
    });
  });

  test('AC-4 a loop of two items gives two turns, each with its own calls', async () => {
    const id = conversation();
    const tags = [11, 22];
    const items = await run('loop', { items: tags.map((tag) => ({ q: question(tag), conversationId: id })) });
    assert.equal(items.length, 2);
    const { conversation: found, turns } = await suite.ctxflow.turns(id, 2);
    assert.equal(found.turnCount, 2);
    assert.equal(turns.length, 2);
    for (const tag of tags) {
      const full = only(turns.filter((t) => t.text.prompt.text === question(tag)), `turn of #${tag}`);
      const item = only(items.filter((i) => i.ctxflow.traceId === full.turn.traceId), `item of #${tag}`);
      assert.equal(item.ctxflow.sent, true);
      assert.equal('warning' in item.ctxflow, false, `warning: ${item.ctxflow.warning}`);
      assert.equal(full.text.answer.text, answerOf(tag));
      assert.equal(chats(full).length, 2);
      assertModelLine(full, MODEL, tag);
      assert.equal(full.turn.toolCalls.length, 1);
      assertCalculator(full, tag);
    }
  });

  test('AC-4 a loop with a second agent: each turn has the agent and nothing of the other', async () => {
    const id = conversation();
    const tags = [12, 23];
    const before = suite.model.chats.length;
    const items = await run('chain', { items: tags.map((tag) => ({ q: question(tag), conversationId: id })) });
    // Agent B did run, with its model and its tool, in both iterations.
    const callsOfB = suite.model.chats.slice(before).filter((c) => c.model === SUB_MODEL);
    assert.equal(callsOfB.length, 4);
    assert.equal(items.length, 2);
    const { conversation: found, turns } = await suite.ctxflow.turns(id, 2);
    assert.equal(found.turnCount, 2);
    assert.equal(turns.length, 2);
    for (const tag of tags) {
      const full = only(turns.filter((t) => t.text.prompt.text === question(tag)), `turn of #${tag}`);
      const item = only(items.filter((i) => i.ctxflow.traceId === full.turn.traceId), `item of #${tag}`);
      assert.equal(item.ctxflow.sent, true);
      assert.equal(full.text.answer.text, answerOf(tag));
      assert.deepEqual(full.spans.map((s) => s.name).sort(), [
        `chat ${MODEL}${RESPONSE_SUFFIX}`,
        'invoke_agent AI Agent',
      ]);
      assert.equal(full.turn.toolCalls.length, 0);
      // An agent without tools makes one call: the stub counts it as the answer.
      const usage = usageOf(MODEL, tag).answer;
      assert.equal(full.turn.cost?.totalCalls, 1);
      const line = only(full.turn.cost?.lines ?? [], 'cost line');
      assert.equal(line.model, `${MODEL}${RESPONSE_SUFFIX}`);
      assert.equal(line.calls, 1);
      assert.equal(line.tokensIn, usage.input);
      assert.equal(line.tokensOut, usage.output);
    }
  });

  test('AC-14 ctxflow after the loop: no turn holds the calls or tokens of another item', async () => {
    const tags = [61, 72, 83];
    const turns = await itemTurns('done', tags.map((tag) => ({ tag, q: question(tag) })));
    const wrong: string[] = turns.flatMap((turn) => turn.answer);
    for (const turn of turns) {
      const { tag, full, spans, warning } = turn;
      wrong.push(...foreignData(turn, tags));
      // The way through "done" is certain: everything of the item is there.
      const usage = usageOf(MODEL, tag);
      const calls = sentModelCalls(spans).length;
      if (calls !== 2 || chats(full).length !== 2) wrong.push(`turn #${tag} has ${calls} of its 2 model calls`);
      const tools = spans.filter((s) => s.name.startsWith('execute_tool ')).length;
      if (tools !== 1 || full.turn.toolCalls.length !== 1) wrong.push(`turn #${tag} has ${tools} of its 1 tool call`);
      if (!shownToolTexts(full).some((shown) => shown.includes(`${CALCULATOR_OFFSET + tag}`))) {
        wrong.push(`turn #${tag} does not show the result of its tool call`);
      }
      if (full.turn.tokensIn !== usage.tools.input + usage.answer.input) {
        wrong.push(`turn #${tag} shows ${full.turn.tokensIn} input tokens`);
      }
      if (full.turn.status !== 'ok') wrong.push(`turn #${tag} shows status ${full.turn.status}`);
      if (warning !== undefined) wrong.push(`turn #${tag} has a warning: ${warning}`);
    }
    assert.deepEqual(wrong, []);
  });

  test('AC-15 older agent in a loop: each turn has only its own tool calls', async () => {
    const lookups = suite.model.lookups.length;
    const inputs = [
      { tag: 14, q: `${question(14)} twice`, calls: 2 },
      { tag: 25, q: question(25), calls: 1 },
    ];
    const turns = await itemTurns('older', inputs);
    // The tool ran twice for the first item and once for the second.
    assert.deepEqual(
      suite.model.lookups.slice(lookups).map((url) => /SENTINEL-TOOL-ARG-\d-item-\d+/.exec(url)?.[0]),
      ['SENTINEL-TOOL-ARG-0-item-14', 'SENTINEL-TOOL-ARG-1-item-14', 'SENTINEL-TOOL-ARG-0-item-25'],
    );
    const wrong: string[] = turns.flatMap((turn) => turn.answer);
    for (const { tag, full, spans, warning } of turns) {
      const expected = only(inputs.filter((i) => i.tag === tag), 'input').calls;
      const sent = spans
        .filter((s) => s.name.startsWith('execute_tool '))
        .map((s) => `${String(attribute(s, 'input.value'))} ${String(attribute(s, 'output.value'))}`);
      for (const [where, calls] of [['sent', sent], ['shown', shownToolTexts(full)]] as const) {
        for (const call of calls) {
          const items = [...call.matchAll(/SENTINEL-TOOL-ARG-\d-item-(\d+)/g)].map((m) => Number(m[1]));
          if (items.length === 0 || items.some((item) => item !== tag)) {
            wrong.push(`turn #${tag}, ${where}: a tool call that is not its own: ${call}`);
          }
        }
        if (calls.length > expected) wrong.push(`turn #${tag}, ${where}: ${calls.length} calls, ${expected} made`);
        if (calls.length < expected && !warning) {
          wrong.push(`turn #${tag}, ${where}: ${calls.length} of ${expected} calls and no warning`);
        }
      }
    }
    assert.deepEqual(wrong, []);
  });

  test('AC-16 a new object after an agent run of three items takes nothing of the run', async () => {
    const id = () => ({ conversationId: conversation() });
    // n8n links the one new object by position, to the first item: that one fails after its tool.
    const items = [
      { tag: 16, q: `${question(16)} explodes`, ...id() },
      { tag: 27, q: question(27), ...id() },
      { tag: 38, q: question(38), ...id() },
    ];
    const chatsBefore = suite.model.chats.length;
    const out = await run('lastonly', { items });
    // Every item of the agent run asked for its tool and called the model again.
    assert.equal(suite.model.chats.length - chatsBefore, 6);
    assert.equal(out.length, 1);
    const turn = await itemTurn(out, items[2] as Asked);
    for (const other of items.slice(0, 2)) {
      assert.equal(await suite.ctxflow.findConversation(other.conversationId), undefined);
    }
    const tags = items.map((i) => i.tag);
    assert.deepEqual([...turn.answer, ...foreignData(turn, tags), ...uncertainTurn(turn)], []);
  });

  test('AC-17 an item that skips the agent in a loop takes nothing of the customer before', async () => {
    const tags = [17, 28];
    const [first, second] = (await itemTurns('skipped', [
      { tag: 17, q: `${question(17)} explodes`, fails: true, skip: false },
      { tag: 28, q: question(28), skip: true, reply: answerOf(28) },
    ])) as [ItemTurn, ItemTurn];
    // The first customer went through the agent: its turn has its calls and its failure.
    assert.equal(chats(first.full).length, 2);
    assert.equal(first.full.turn.tokensIn, usageOf(MODEL, 17).tools.input);
    assert.equal(first.full.turn.status, 'error');
    assertCalculator(first.full, 17);
    assert.deepEqual(
      [
        ...first.answer,
        ...second.answer,
        ...foreignData(first, tags),
        ...foreignData(second, tags),
        ...uncertainTurn(second),
      ],
      [],
    );
  });

  test('AC-18 new objects in another order after "done" take nothing of any run', async () => {
    const tags = [18, 29, 39];
    const turns = await itemTurns('reordered', [
      { tag: 18, q: `${question(18)} explodes`, fails: true },
      { tag: 29, q: question(29) },
      { tag: 39, q: question(39) },
    ]);
    assert.deepEqual(
      turns.flatMap((turn) => [...turn.answer, ...foreignData(turn, tags), ...uncertainTurn(turn)]),
      [],
    );
  });

  test('AC-5 two items in one agent run: own question and tools, no model calls, a warning', async () => {
    const id = conversation();
    // A node between the agent and ctxflow drops #33 and puts #55 before #44, so that the
    // position of an item no longer says which one of the agent run it is.
    const input = [33, 44, 55].map((tag) => ({ q: question(tag), conversationId: id }));
    const items = await run('many', { items: input });
    const tags = [55, 44];
    assert.deepEqual(items.map((i) => i.output), tags.map(answerOf));
    const { turns } = await suite.ctxflow.turns(id, 2);
    assert.equal(turns.length, 2);
    for (const tag of tags) {
      const full = only(turns.filter((t) => t.text.prompt.text === question(tag)), `turn of #${tag}`);
      const item = only(items.filter((i) => i.ctxflow.traceId === full.turn.traceId), `item of #${tag}`);
      assert.equal(item.ctxflow.sent, true);
      assert.ok(item.ctxflow.warning, 'the warning says that the model calls are not sent');
      assert.match(item.ctxflow.warning, /model/i);
      assert.equal(full.text.answer.text, answerOf(tag));
      assert.equal(chats(full).length, 0);
      assert.equal(full.turn.toolCalls.length, 1);
      assertCalculator(full, tag);
    }
  });

  test('AC-6 a sub-agent is inside its tool call, and the conversation has one turn', async () => {
    const id = conversation();
    const item = only(await run('sub', { q: question(5), conversationId: id }), 'item');
    assert.equal(item.ctxflow.sent, true);
    const { conversation: found, turns } = await suite.ctxflow.turns(id, 1);
    assert.equal(found.turnCount, 1);
    const full = only(turns, 'turn');
    assert.equal(full.text.prompt.text, question(5));
    assert.equal(full.text.answer.text, answerOf(5));
    const span = (name: string) => only(full.spans.filter((s) => s.name === name), `span ${name}`);
    const root = span('invoke_agent AI Agent');
    const call = span('execute_tool Researcher');
    const sub = span('invoke_agent Researcher');
    assert.equal(call.parentSpanId, root.spanId);
    assert.equal(sub.parentSpanId, call.spanId);
    assert.equal(span('execute_tool Sub_Calculator').parentSpanId, sub.spanId);
    assert.equal(chats(full).filter((c) => c.parentSpanId === root.spanId).length, 2);
    assert.equal(chats(full).filter((c) => c.parentSpanId === sub.spanId).length, 2);
    // The stub asks the sub-agent about item #1005.
    assertModelLine(full, MODEL, 5);
    assertModelLine(full, SUB_MODEL, 1005);
    const researcher = toolCall(full, 'Researcher');
    assert.equal(researcher.kind, 'tool');
    assert.ok(researcher.input.includes('research #1005'), `arguments: ${researcher.input}`);
    assertCalculator(full, 1005, 'Sub_Calculator');
    const spans = suite.proxy.spansOf(item.ctxflow.traceId);
    const sent = only(spans.filter((s) => s.name === 'invoke_agent Researcher'), 'sub-agent span');
    assert.ok(String(attribute(sent, 'input.value')).includes('research #1005'), 'question of the sub-agent');
    assert.ok(String(attribute(sent, 'output.value')).includes(answerOf(1005)), 'answer of the sub-agent');
    assertInsideParents(spans);

    assert.equal(spans.length, 8);
    const named = (name: string) => only(spans.filter((s) => s.name === name), `span ${name}`);
    assertAttributeNames(named('invoke_agent AI Agent'), AGENT_ATTRIBUTES);
    assertAttributeNames(named('execute_tool Researcher'), TOOL_ATTRIBUTES);
    assertAttributeNames(sent, SUB_AGENT_ATTRIBUTES);
    assertAttributeNames(named('execute_tool Sub_Calculator'), TOOL_ATTRIBUTES);
    for (const agent of [named('invoke_agent AI Agent'), sent]) {
      const calls = sentModelCalls(spans.filter((s) => s.parentSpanId === agent.spanId));
      assert.equal(calls.length, 2);
      const [first, second] = calls as [OtlpSpan, OtlpSpan];
      assertAttributeNames(first, CHAT_ATTRIBUTES);
      assertAttributeNames(second, [...CHAT_ATTRIBUTES, 'output.value']);
    }
  });

  test('AC-7 an agent that fails and continues gives one failed turn with the failed model call', async () => {
    const id = conversation();
    const item = only(await run('fail', { q: 'boom #6', conversationId: id }), 'item');
    assert.ok(item.error, 'the item of the agent goes on');
    assert.equal(item.ctxflow.sent, true);
    const { conversation: found, turns } = await suite.ctxflow.turns(id, 1);
    assert.equal(found.turnCount, 1);
    const full = only(turns, 'turn');
    assert.equal(full.turn.status, 'error');
    assert.equal(full.text.prompt.text, 'boom #6');
    assert.equal(full.text.answer.text, null);
    assert.equal(only(chats(full), 'model call').status, 'error');

    const spans = suite.proxy.spansOf(item.ctxflow.traceId);
    const failed = only(sentModelCalls(spans), 'model call sent');
    assert.equal(failed.status?.code, 2);
    assert.ok(failed.status?.message, 'the error message, with Send Text on');
    assert.ok(attribute(failed, 'error.type'), 'error.type of the failed call');
    // No response: the model is the requested one.
    assert.equal(attribute(failed, 'ctxflow.llm.model'), MODEL);
    assert.equal(failed.name, `chat ${MODEL}`);
  });

  test('AC-8 Send Text off: no text in the request; structure, tokens, ids and hashes are there', async () => {
    const id = conversation();
    const item = only(await run('secret', { q: question(7), conversationId: id }), 'item');
    assert.equal(item.ctxflow.sent, true);
    const raw = only(suite.proxy.rawOf(item.ctxflow.traceId), 'request');
    assert.doesNotMatch(raw, /SENTINEL/, 'question, answer, prompts, arguments and documents stay in n8n');
    for (const text of [`7+${CALCULATOR_OFFSET}`, `${CALCULATOR_OFFSET + 7}`]) {
      assert.ok(!raw.includes(text), `the calculator text ${text} stays in n8n`);
    }
    const spans = suite.proxy.spansOf(item.ctxflow.traceId);
    for (const span of spans) {
      assert.equal(attribute(span, 'input.value'), undefined, `input of ${span.name}`);
      assert.equal(attribute(span, 'output.value'), undefined, `output of ${span.name}`);
    }
    const retrieval = only(spans.filter((s) => s.name === 'execute_tool Policy_KB'), 'retrieval span');
    assert.deepEqual(attribute(retrieval, 'ctxflow.retrieval.item_ids'), [DOCUMENT_ID]);
    assert.match(String(attribute(retrieval, 'ctxflow.retrieval.item_hashes')), /^[0-9a-f]{64}$/);

    const full = only((await suite.ctxflow.turns(id, 1)).turns, 'turn');
    assert.equal(full.spans.length, 5);
    assertModelLine(full, MODEL, 7);
    assert.equal(full.turn.toolCalls.length, 2);
    assert.equal(only(toolCall(full, 'Policy_KB').contextItems, 'document').hasContentHash, true);
    assert.equal(full.text.prompt.text, null);
    assert.equal(full.text.answer.text, null);
  });

  test('AC-8 Send Text off: the error message stays in n8n', async () => {
    const id = conversation();
    const item = only(await run('secretfail', { q: 'boom SENTINEL-QUESTION', conversationId: id }), 'item');
    assert.equal(item.ctxflow.sent, true);
    const raw = only(suite.proxy.rawOf(item.ctxflow.traceId), 'request');
    assert.doesNotMatch(raw, /SENTINEL|model refused|boom/);
    const spans = suite.proxy.spansOf(item.ctxflow.traceId);
    assert.ok(spans.some((s) => s.status?.code === 2), 'the failure is still marked');
    for (const span of spans) assert.ok(!span.status?.message, `message of ${span.name}`);
    const full = only((await suite.ctxflow.turns(id, 1)).turns, 'turn');
    assert.equal(full.turn.status, 'error');
  });

  test('AC-8 Send Text off: an argument called `tool` is not taken for the name of the tool', async () => {
    const id = conversation();
    const lookups = suite.model.lookups.length;
    const item = only(await run('toolarg', { q: `${question(10)} twice`, conversationId: id }), 'item');
    // The tool ran in two rounds, each with its own argument.
    assert.deepEqual(
      suite.model.lookups.slice(lookups).map((url) => /SENTINEL-TOOL-ARG-\d/.exec(url)?.[0]),
      ['SENTINEL-TOOL-ARG-0', 'SENTINEL-TOOL-ARG-1'],
    );
    assert.equal(item.ctxflow.sent, true);
    const raw = only(suite.proxy.rawOf(item.ctxflow.traceId), 'request');
    assert.doesNotMatch(raw, /SENTINEL/, 'the argument stays in n8n');
    const calls = suite.proxy.spansOf(item.ctxflow.traceId).filter((s) => s.name.startsWith('execute_tool '));
    assert.deepEqual(
      calls.map((s) => [s.name, attribute(s, 'ctxflow.tool.name')]),
      [['execute_tool Lookup', 'Lookup'], ['execute_tool Lookup', 'Lookup']],
    );
    const full = only((await suite.ctxflow.turns(id, 1)).turns, 'turn');
    assert.deepEqual(full.turn.toolCalls.map((c) => c.toolName), ['Lookup', 'Lookup']);
  });

  test('AC-8 Send Text that gives nothing sends no text and warns', async () => {
    const id = conversation();
    const item = only(await run('nosendtext', { q: question(13), conversationId: id }), 'item');
    assert.equal(item.ctxflow.sent, true);
    const raw = only(suite.proxy.rawOf(item.ctxflow.traceId), 'request');
    assert.doesNotMatch(raw, /SENTINEL/, 'question, answer, prompts, arguments and documents stay in n8n');
    for (const text of [`13+${CALCULATOR_OFFSET}`, `${CALCULATOR_OFFSET + 13}`]) {
      assert.ok(!raw.includes(text), `the calculator text ${text} stays in n8n`);
    }
    assert.match(item.ctxflow.warning ?? '', /send ?text/i, 'the warning names Send Text');
  });

  const connection = /connect|ECONNREFUSED|ECONNRESET|unreachable|could not reach|network|timed? ?out/i;
  for (const [path, what, reason, other, key] of [
    ['down', 'ctxflow down', connection, /401/, () => suite.config.ingestKey],
    ['badkey', 'a wrong key', /401|\bkey\b/i, connection, () => WRONG_KEY],
  ] as const) {
    test(`AC-9 ${what}: the workflow ends well, sent false and a reason without the key`, async () => {
      const item = only(await run(path, { q: question(8), conversationId: conversation() }), 'item');
      const { ctxflow, ...rest } = item;
      assert.deepEqual(rest, { output: answerOf(8) });
      assert.equal(ctxflow.sent, false);
      assert.ok(ctxflow.warning, 'a warning with the reason');
      assert.match(ctxflow.warning, reason);
      assert.doesNotMatch(ctxflow.warning, other);
      assert.ok(!JSON.stringify(item).includes(key()), 'the key is not in the item');
    });
  }

  test('text hashes of the retrieved documents equal the vectors of the SDKs', async () => {
    const cases = await textHashCases();
    const id = conversation();
    const item = only(await run('vectors', { q: question(9), conversationId: id }), 'item');
    assert.equal(item.ctxflow.sent, true);
    const span = only(
      suite.proxy.spansOf(item.ctxflow.traceId).filter((s) => s.name === 'execute_tool Policy_KB'),
      'retrieval span',
    );
    const ids = attribute(span, 'ctxflow.retrieval.item_ids') as string[];
    const hashes = attribute(span, 'ctxflow.retrieval.item_hashes') as string[];
    assert.equal(ids.length, cases.length);
    assert.equal(hashes.length, cases.length);
    // A text with no hash is sent as "".
    assert.deepEqual(
      Object.fromEntries(ids.map((source, i) => [source, hashes[i]])),
      Object.fromEntries(cases.map((c) => [c.source, c.hash ?? ''])),
    );
  });
});
