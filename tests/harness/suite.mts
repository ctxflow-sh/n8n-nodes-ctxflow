/** Start and stop everything that the suite needs. */
import { readFile } from 'node:fs/promises';
import { ctxflowConfig } from './config.mts';
import { ctxflowReader } from './ctxflow.mts';
import { freePort } from './http.mts';
import { PACKAGE_NAME, startN8n, type N8n, type Reference } from './n8n.mts';
import { startProxy, type RecordingProxy } from './proxy.mts';
import { startStubModel, type StubModel } from './stub-model.mts';
import {
  agentWorkflow,
  ingestWorkflow,
  type AgentShape,
  type Bindings,
} from './workflows.mts';

export const DOCUMENT_ID = 'warranty.md';
export const DOCUMENT_TEXT = 'SENTINEL-DOC The kettle has a two year warranty.';
/** A key that ctxflow refuses. */
export const WRONG_KEY = 'ctx_wrong-key-of-the-tests';

export interface TextHashCase {
  text: string;
  hash: string | null;
}

/**
 * The vectors of the SDKs that a vector store of n8n can hold: it takes no empty document,
 * and it drops a U+FEFF at the start of a text (decoded as a byte order mark).
 */
export async function textHashCases(): Promise<(TextHashCase & { source: string })[]> {
  const file = new URL('../fixtures/text-hash.json', import.meta.url);
  const { cases } = JSON.parse(await readFile(file, 'utf8')) as { cases: TextHashCase[] };
  return cases.map((c, index) => ({ ...c, source: `v${index}` })).filter((c) => c.text !== '' && !c.text.startsWith('\uFEFF'));
}

const WORKFLOWS: Record<string, AgentShape> = {
  chat: { calculator: true, store: 'kb', memory: true },
  loop: { calculator: true, items: 'loop' },
  done: { calculator: true, items: 'loop', onDone: true },
  older: { lookup: true, items: 'loop', agentVersion: 2.2 },
  lastonly: { calculator: true, items: 'many', code: 'last', continueOnFail: true },
  skipped: { calculator: true, items: 'loop', skip: true, continueOnFail: true },
  reordered: { calculator: true, items: 'loop', onDone: true, code: 'rotate', continueOnFail: true },
  chain: { items: 'loop', secondAgent: true },
  many: { calculator: true, items: 'many', dropAndReorder: '#33' },
  sub: { subAgent: true },
  fail: { continueOnFail: true },
  secret: { calculator: true, store: 'kb', sendText: false, systemMessage: 'SENTINEL-SYSTEM' },
  toolarg: { lookup: true, sendText: false },
  nosendtext: { calculator: true, store: 'kb', sendText: '={{ $json.missing }}', systemMessage: 'SENTINEL-SYSTEM' },
  secretfail: { continueOnFail: true, sendText: false },
  badkey: { calculator: true, credential: 'bad' },
  down: { calculator: true, credential: 'down' },
  vectors: { store: 'vectors' },
};

export interface SuiteOptions {
  binary: string;
  packageDir: string;
}

export async function startSuite(options: SuiteOptions) {
  const config = ctxflowConfig();
  const stops: (() => Promise<void>)[] = [];
  async function stop(): Promise<void> {
    for (const close of stops.splice(0).reverse()) await close();
  }

  try {
    const model: StubModel = await startStubModel();
    stops.push(model.close);
    const proxy: RecordingProxy = await startProxy(config.url);
    stops.push(proxy.close);
    const n8n: N8n = await startN8n(options);
    stops.push(n8n.stop);

    const modelCredential = await n8n.createCredential('stub model', 'openAiApi', {
      apiKey: 'sk-stub',
      url: model.url,
    });
    const credentials: Record<string, Reference> = {};
    const closed = `http://127.0.0.1:${await freePort()}`;
    for (const [name, baseUrl, apiKey] of [
      ['good', proxy.url, config.ingestKey],
      ['bad', proxy.url, WRONG_KEY],
      ['down', closed, config.ingestKey],
    ] as const) {
      credentials[name] = await n8n.createCredential(`ctxflow ${name}`, 'ctxflowApi', { baseUrl, apiKey });
    }
    const bindings: Bindings = {
      model: modelCredential,
      modelUrl: model.url,
      record: (settings, credential) => ({
        id: 'ctxflow',
        name: 'ctxflow',
        type: `${PACKAGE_NAME}.ctxflow`,
        typeVersion: 1,
        position: [0, 0],
        parameters: {
          resource: 'turn',
          operation: 'record',
          ...(settings.agentNode === undefined ? {} : { agentNode: settings.agentNode }),
          question: settings.question,
          ...(settings.answer === undefined ? {} : { answer: settings.answer }),
          conversationId: settings.conversationId,
          options: settings.options ?? {},
        },
        credentials: { ctxflowApi: credentials[credential] },
      }),
    };

    await n8n.createWorkflow(ingestWorkflow(bindings, 'ingest-kb', 'kb'));
    await n8n.createWorkflow(ingestWorkflow(bindings, 'ingest-vectors', 'vectors'));
    for (const [path, shape] of Object.entries(WORKFLOWS)) {
      await n8n.createWorkflow(agentWorkflow(bindings, path, shape));
    }
    await n8n.webhook('ingest-kb', { docs: [{ text: DOCUMENT_TEXT, source: DOCUMENT_ID }] });
    await n8n.webhook('ingest-vectors', { docs: await textHashCases() });

    return { n8n, model, proxy, ctxflow: ctxflowReader(config), config, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export type Suite = Awaited<ReturnType<typeof startSuite>>;
