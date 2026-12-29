/** The workflows of the suite, as a user builds them around the ctxflow node. */
import type { Reference } from './n8n.mts';
import { MODEL, SUB_MODEL } from './stub-model.mts';

const LANGCHAIN = '@n8n/n8n-nodes-langchain.';

export interface WorkflowNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, unknown>;
  [key: string]: unknown;
}

type Connections = Record<string, Record<string, { node: string; type: string; index: number }[][]>>;

/** What a test sets on the ctxflow node. Everything else keeps its default. */
export interface RecordSettings {
  /** Left out: the default, the node before. */
  agentNode?: string;
  question: string;
  /** Left out: the default, `output` of the item. */
  answer?: string;
  conversationId: string;
  options?: Record<string, unknown>;
}

export interface Bindings {
  model: Reference;
  modelUrl: string;
  /** Build the node under test with the given credential. */
  record(settings: RecordSettings, credential: string): WorkflowNode;
}

function node(
  name: string,
  type: string,
  typeVersion: number,
  parameters: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): WorkflowNode {
  const id = name.replaceAll(' ', '-').toLowerCase();
  return { id, name, type, typeVersion, position: [0, 0], parameters, ...extra };
}

class Graph {
  nodes: WorkflowNode[] = [];
  connections: Connections = {};

  add(...nodes: WorkflowNode[]): void {
    this.nodes.push(...nodes);
  }

  link(from: string, to: string, type = 'main', output = 0, input = 0): void {
    const outputs = ((this.connections[from] ??= {})[type] ??= []);
    while (outputs.length <= output) outputs.push([]);
    outputs[output]?.push({ node: to, type, index: input });
  }

  build(name: string): Record<string, unknown> {
    const { nodes, connections } = this;
    return { name, nodes, connections, settings: { executionOrder: 'v1' } };
  }
}

function webhook(path: string): WorkflowNode {
  return node(
    'Webhook',
    'n8n-nodes-base.webhook',
    2,
    { httpMethod: 'POST', path, responseMode: 'lastNode', responseData: 'allEntries' },
    { webhookId: path },
  );
}

function splitOut(field: string): WorkflowNode {
  return node('Split', 'n8n-nodes-base.splitOut', 1, { fieldToSplitOut: field, options: {} });
}

function filterOut(text: string): WorkflowNode {
  return node('Filter', 'n8n-nodes-base.filter', 2.2, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [
        {
          id: 'drop',
          leftValue: '={{ $json.output }}',
          rightValue: text,
          operator: { type: 'string', operation: 'notContains' },
        },
      ],
      combinator: 'and',
    },
    options: {},
  });
}

function sortDescending(field: string): WorkflowNode {
  return node('Sort', 'n8n-nodes-base.sort', 1, {
    sortFieldsUi: { sortField: [{ fieldName: field, order: 'descending' }] },
    options: {},
  });
}

/** New objects without `pairedItem`: the answers of the input with the texts of `Split`. */
function newObjects(which: 'last' | 'rotate'): WorkflowNode {
  const pick = which === 'last' ? 'rows.splice(0, rows.length - 1);' : 'rows.push(rows.shift());';
  return node('Code', 'n8n-nodes-base.code', 2, {
    jsCode: `const asked = $('Split').all();
const rows = $input.all().map((item, i) => ({
  json: { q: asked[i].json.q, conversationId: asked[i].json.conversationId, output: item.json.output },
}));
${pick}
return rows;`,
  });
}

/** True for the items with \`skip\`. */
function ifSkip(): WorkflowNode {
  return node('If', 'n8n-nodes-base.if', 2.2, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
      conditions: [
        {
          id: 'skip',
          leftValue: '={{ $json.skip }}',
          rightValue: '',
          operator: { type: 'boolean', operation: 'true', singleValue: true },
        },
      ],
      combinator: 'and',
    },
    looseTypeValidation: true,
    options: {},
  });
}

/** The answer of an item that skips the agent, merged by position with the item itself. */
function replyAndMerge(): WorkflowNode[] {
  return [
    node('Reply', 'n8n-nodes-base.set', 3.4, {
      assignments: {
        assignments: [{ id: 'output', name: 'output', value: '={{ $json.reply }}', type: 'string' }],
      },
      options: {},
    }),
    node('Merge', 'n8n-nodes-base.merge', 3.2, {
      mode: 'combine',
      combineBy: 'combineByPosition',
      options: {},
    }),
  ];
}

function model(bindings: Pick<Bindings, 'model' | 'modelUrl'>, name: string, id: string): WorkflowNode {
  return node(
    name,
    `${LANGCHAIN}lmChatOpenAi`,
    1.3,
    {
      model: { __rl: true, mode: 'id', value: id },
      responsesApiEnabled: false,
      options: { baseURL: bindings.modelUrl, maxRetries: 0 },
    },
    { credentials: { openAiApi: bindings.model } },
  );
}

function embeddings(bindings: Bindings): WorkflowNode {
  return node(
    'Embeddings',
    `${LANGCHAIN}embeddingsOpenAi`,
    1.2,
    { options: { baseURL: bindings.modelUrl } },
    { credentials: { openAiApi: bindings.model } },
  );
}

function memoryKey(key: string): Record<string, unknown> {
  return { __rl: true, mode: 'id', value: key };
}

/** Insert `body.docs` (`{ text, source }`) into an in-memory vector store, unsplit. */
export function ingestWorkflow(bindings: Bindings, path: string, store: string): Record<string, unknown> {
  const graph = new Graph();
  graph.add(
    webhook(path),
    splitOut('body.docs'),
    node('Store', `${LANGCHAIN}vectorStoreInMemory`, 1.3, {
      mode: 'insert',
      memoryKey: memoryKey(store),
      clearStore: true,
    }),
    // The other splitters trim the text; the token splitter stores it as it is.
    node('Loader', `${LANGCHAIN}documentDefaultDataLoader`, 1.1, {
      jsonMode: 'expressionData',
      jsonData: '={{ $json.text }}',
      textSplittingMode: 'custom',
      options: { metadata: { metadataValues: [{ name: 'source', value: '={{ $json.source }}' }] } },
    }),
    node('Splitter', `${LANGCHAIN}textSplitterTokenSplitter`, 1, { chunkSize: 100000, chunkOverlap: 0 }),
    embeddings(bindings),
  );
  graph.link('Splitter', 'Loader', 'ai_textSplitter');
  graph.link('Webhook', 'Split');
  graph.link('Split', 'Store');
  graph.link('Loader', 'Store', 'ai_document');
  graph.link('Embeddings', 'Store', 'ai_embedding');
  return graph.build(path);
}

function set(name: string, field: string, value: string): WorkflowNode {
  return node(name, 'n8n-nodes-base.set', 3.4, {
    assignments: { assignments: [{ id: field, name: field, value, type: 'string' }] },
    includeOtherFields: true,
    options: {},
  });
}

/**
 * No agent. `Split` feeds an IF, whose "false" branch `Standard` gets nothing when every item
 * is `vip`, and `Audit`. `Merge` joins `Vip` and `Audit`, and `ctxflow` ends the workflow.
 */
export function branchWorkflow(path: string, ctxflow: WorkflowNode): Record<string, unknown> {
  const graph = new Graph();
  graph.add(
    webhook(path),
    splitOut('body.items'),
    node('Check', 'n8n-nodes-base.if', 2.2, {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: 'vip',
            leftValue: '={{ $json.vip }}',
            rightValue: '',
            operator: { type: 'boolean', operation: 'true', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      looseTypeValidation: true,
      options: {},
    }),
    set('Vip', 'note', 'SENTINEL-VIP'),
    set('Standard', 'note', 'SENTINEL-STANDARD'),
    set('Audit', 'audit', 'SENTINEL-AUDIT'),
    node('Merge', 'n8n-nodes-base.merge', 3.2, { mode: 'append' }),
    ctxflow,
  );
  graph.link('Webhook', 'Split');
  graph.link('Split', 'Check');
  graph.link('Split', 'Audit');
  graph.link('Check', 'Vip', 'main', 0);
  graph.link('Check', 'Standard', 'main', 1);
  graph.link('Vip', 'Merge', 'main', 0, 0);
  graph.link('Audit', 'Merge', 'main', 0, 1);
  graph.link('Merge', 'ctxflow');
  return graph.build(path);
}

/** `Fails` throws and goes on; it is the only node whose run has an error. */
export function failingWorkflow(path: string, ctxflow: WorkflowNode): Record<string, unknown> {
  const graph = new Graph();
  graph.add(
    webhook(path),
    set('Before', 'note', 'SENTINEL-BEFORE'),
    node(
      'Fails',
      'n8n-nodes-base.stopAndError',
      1,
      { errorMessage: 'SENTINEL-FAILURE' },
      { onError: 'continueRegularOutput' },
    ),
    node('After', 'n8n-nodes-base.noOp', 1, {}),
    ctxflow,
  );
  graph.link('Webhook', 'Before');
  graph.link('Before', 'Fails');
  graph.link('Fails', 'After');
  graph.link('After', 'ctxflow');
  return graph.build(path);
}

/** Webhook and these nodes, one after the other. */
export function chainWorkflow(path: string, ...nodes: WorkflowNode[]): Record<string, unknown> {
  const graph = new Graph();
  graph.add(webhook(path), ...nodes);
  nodes.forEach((next, i) => graph.link(nodes[i - 1]?.name ?? 'Webhook', next.name));
  return graph.build(path);
}

/** Webhook, one item for each entry of the list in this field, and this node. */
export function splitWorkflow(path: string, field: string, last: WorkflowNode): Record<string, unknown> {
  const graph = new Graph();
  graph.add(webhook(path), splitOut(field), last);
  graph.link('Webhook', 'Split');
  graph.link('Split', last.name);
  return graph.build(path);
}

/** Webhook, `before`, an AI Agent with a calculator, and the nodes of `after` in a chain. */
export function agentChainWorkflow(
  path: string,
  bindings: Pick<Bindings, 'model' | 'modelUrl'>,
  chain: { before?: WorkflowNode; systemMessage: string; after: WorkflowNode[] },
): Record<string, unknown> {
  const graph = new Graph();
  const agent = node('AI Agent', `${LANGCHAIN}agent`, 3, {
    promptType: 'define',
    text: '={{ $json.body.q }}',
    options: { systemMessage: chain.systemMessage },
  });
  const main = [...(chain.before ? [chain.before] : []), agent, ...chain.after];
  graph.add(webhook(path), ...main);
  main.forEach((next, i) => graph.link(main[i - 1]?.name ?? 'Webhook', next.name));
  graph.add(model(bindings, 'Chat Model', MODEL), node('Calculator', `${LANGCHAIN}toolCalculator`, 1, {}));
  graph.link('Chat Model', 'AI Agent', 'ai_languageModel');
  graph.link('Calculator', 'AI Agent', 'ai_tool');
  return graph.build(path);
}

export interface AgentShape {
  /** One item from the webhook, several items in one agent run, or a loop of one item each. */
  items?: 'one' | 'many' | 'loop';
  /** Loop only: ctxflow on the "done" output, with the items of all the iterations. */
  onDone?: boolean;
  /**
   * A Code node that returns new objects `{ q, conversationId, output }` before ctxflow, after
   * the agent run of several items or after "done": only the last one, or all of them with the
   * first moved to the end.
   */
  code?: 'last' | 'rotate';
  /** Loop only: an item with `skip` does not go to the agent; a Merge makes its `{ output: reply }`. */
  skip?: boolean;
  /** Version of the AI Agent node; left out: 3. */
  agentVersion?: number;
  /** Between the agent and ctxflow: drop the answers with this text and sort the rest, last first. */
  dropAndReorder?: string;
  calculator?: boolean;
  /** Each item brings its End User ID as `userId`. */
  userPerItem?: boolean;
  /** HTTP Request Tool `Lookup`, whose only argument is called `tool`. */
  lookup?: boolean;
  /** In-memory vector store used as the tool `Policy_KB`. */
  store?: string;
  memory?: boolean;
  /** AI Agent Tool `Researcher` with its own model and calculator. */
  subAgent?: boolean;
  /** Loop only: `Agent B`, with its own model and calculator, between the agent and ctxflow. */
  secondAgent?: boolean;
  systemMessage?: string;
  continueOnFail?: boolean;
  /** A text is an expression. */
  sendText?: boolean | string;
  credential?: string;
}

/**
 * Webhook, AI Agent and ctxflow. The body is `{ q, conversationId }`, or
 * `{ items: [{ q, conversationId }] }` for several items.
 */
export function agentWorkflow(bindings: Bindings, path: string, shape: AgentShape): Record<string, unknown> {
  const items = shape.items ?? 'one';
  const graph = new Graph();
  const inLoop = shape.onDone ? "$('Split').all()[$itemIndex].json" : "$('Loop').first(1, $runIndex).json";
  const paths = { one: "$('Webhook').item.json.body", many: "$('Split').item.json", loop: inLoop };
  // The objects of the Code node bring their own texts.
  const input = shape.code === undefined ? paths[items] : '$json';
  const options: Record<string, unknown> = { endUserId: 'user-42' };
  if (shape.userPerItem) options.endUserId = `={{ ${input}.userId }}`;
  if (shape.sendText !== undefined) options.sendText = shape.sendText;

  graph.add(
    webhook(path),
    node(
      'AI Agent',
      `${LANGCHAIN}agent`,
      shape.agentVersion ?? 3,
      {
        promptType: 'define',
        text: items === 'one' ? '={{ $json.body.q }}' : '={{ $json.q }}',
        options: { systemMessage: shape.systemMessage ?? 'You are support.' },
      },
      shape.continueOnFail ? { onError: 'continueRegularOutput' } : {},
    ),
    model(bindings, 'Chat Model', MODEL),
    bindings.record(
      {
        agentNode:
          shape.dropAndReorder === undefined && !shape.secondAgent && !shape.onDone && !shape.code && !shape.skip
            ? undefined
            : 'AI Agent',
        answer: shape.secondAgent ? "={{ $('AI Agent').first(0, $runIndex).json.output }}" : undefined,
        question: `={{ ${input}.q }}`,
        conversationId: `={{ ${input}.conversationId }}`,
        options,
      },
      shape.credential ?? 'good',
    ),
  );
  graph.link('Chat Model', 'AI Agent', 'ai_languageModel');

  if (items === 'one') {
    graph.link('Webhook', 'AI Agent');
    graph.link('AI Agent', 'ctxflow');
  } else {
    graph.add(splitOut('body.items'));
    graph.link('Webhook', 'Split');
    if (items === 'many') {
      graph.link('Split', 'AI Agent');
      if (shape.code !== undefined) {
        graph.add(newObjects(shape.code));
        graph.link('AI Agent', 'Code');
        graph.link('Code', 'ctxflow');
      } else if (shape.dropAndReorder === undefined) {
        graph.link('AI Agent', 'ctxflow');
      } else {
        graph.add(filterOut(shape.dropAndReorder), sortDescending('output'));
        graph.link('AI Agent', 'Filter');
        graph.link('Filter', 'Sort');
        graph.link('Sort', 'ctxflow');
      }
    } else if (shape.onDone) {
      graph.add(node('Loop', 'n8n-nodes-base.splitInBatches', 3, { options: {} }));
      graph.link('Split', 'Loop');
      if (shape.code === undefined) {
        graph.link('Loop', 'ctxflow', 'main', 0);
      } else {
        graph.add(newObjects(shape.code));
        graph.link('Loop', 'Code', 'main', 0);
        graph.link('Code', 'ctxflow');
      }
      graph.link('Loop', 'AI Agent', 'main', 1);
      graph.link('AI Agent', 'Loop');
    } else {
      graph.add(
        node('Loop', 'n8n-nodes-base.splitInBatches', 3, { options: {} }),
        node('Done', 'n8n-nodes-base.noOp', 1, {}),
      );
      graph.link('Split', 'Loop');
      graph.link('Loop', 'Done', 'main', 0);
      if (shape.skip) {
        graph.add(ifSkip(), ...replyAndMerge());
        graph.link('Loop', 'If', 'main', 1);
        graph.link('If', 'Reply', 'main', 0);
        graph.link('If', 'Merge', 'main', 0, 0);
        graph.link('Reply', 'Merge', 'main', 0, 1);
        graph.link('Merge', 'ctxflow');
        graph.link('If', 'AI Agent', 'main', 1);
      } else {
        graph.link('Loop', 'AI Agent', 'main', 1);
      }
      if (shape.secondAgent) {
        graph.add(
          // Another tag than the one of the agent, so that its texts and tokens differ.
          node('Agent B', `${LANGCHAIN}agent`, 3, {
            promptType: 'define',
            text: "={{ $json.output.replace('#', '#9') }}",
            options: {},
          }),
          model(bindings, 'Model B', SUB_MODEL),
          node('Calculator B', `${LANGCHAIN}toolCalculator`, 1, {}),
        );
        graph.link('Model B', 'Agent B', 'ai_languageModel');
        graph.link('Calculator B', 'Agent B', 'ai_tool');
        graph.link('AI Agent', 'Agent B');
        graph.link('Agent B', 'ctxflow');
      } else {
        graph.link('AI Agent', 'ctxflow');
      }
      graph.link('ctxflow', 'Loop');
    }
  }

  if (shape.memory) {
    graph.add(
      node('Memory', `${LANGCHAIN}memoryBufferWindow`, 1.3, {
        sessionIdType: 'customKey',
        sessionKey: '={{ $json.body.conversationId }}',
      }),
    );
    graph.link('Memory', 'AI Agent', 'ai_memory');
  }
  if (shape.store) {
    graph.add(
      node('Policy KB', `${LANGCHAIN}vectorStoreInMemory`, 1.3, {
        mode: 'retrieve-as-tool',
        toolName: 'policy_kb',
        toolDescription: 'Policy documents',
        memoryKey: memoryKey(shape.store),
        topK: 100,
      }),
      embeddings(bindings),
    );
    graph.link('Policy KB', 'AI Agent', 'ai_tool');
    graph.link('Embeddings', 'Policy KB', 'ai_embedding');
  }
  if (shape.calculator) {
    graph.add(node('Calculator', `${LANGCHAIN}toolCalculator`, 1, {}));
    graph.link('Calculator', 'AI Agent', 'ai_tool');
  }
  if (shape.lookup) {
    graph.add(
      node('Lookup', 'n8n-nodes-base.httpRequestTool', 4.2, {
        toolDescription: 'Looks something up',
        url: `${bindings.modelUrl}/lookup`,
        sendQuery: true,
        queryParameters: {
          parameters: [{ name: 'q', value: "={{ $fromAI('tool', 'What to look up', 'string') }}" }],
        },
        options: {},
      }),
    );
    graph.link('Lookup', 'AI Agent', 'ai_tool');
  }
  if (shape.subAgent) {
    graph.add(
      node('Researcher', `${LANGCHAIN}agentTool`, 3, {
        toolDescription: 'Researches a question',
        text: '={{ $fromAI("input", "The question", "string") }}',
        options: {},
      }),
      model(bindings, 'Sub Model', SUB_MODEL),
      node('Sub Calculator', `${LANGCHAIN}toolCalculator`, 1, {}),
    );
    graph.link('Researcher', 'AI Agent', 'ai_tool');
    graph.link('Sub Model', 'Researcher', 'ai_languageModel');
    graph.link('Sub Calculator', 'Researcher', 'ai_tool');
  }
  return graph.build(path);
}
