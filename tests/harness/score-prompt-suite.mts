/** Start and stop what the Score and Prompt tests need: one n8n and its workflows. */
import { randomUUID } from 'node:crypto';
import { ctxflowConfig } from './config.mts';
import { ctxflowAdmin } from './ctxflow-admin.mts';
import { ctxflowReader } from './ctxflow.mts';
import { PACKAGE_NAME, startN8n, type Reference } from './n8n.mts';
import { startProxy, type Stub } from './proxy.mts';
import { variantText, type Assignment } from './score-prompt-checks.mts';
import { startStubModel } from './stub-model.mts';
import { agentChainWorkflow, chainWorkflow, splitWorkflow, type WorkflowNode } from './workflows.mts';

function ctxflowNode(
  name: string,
  credential: Reference,
  parameters: Record<string, unknown>,
  settings: Record<string, unknown> = {},
): WorkflowNode {
  return {
    id: name,
    name,
    type: `${PACKAGE_NAME}.ctxflow`,
    typeVersion: 1,
    position: [0, 0],
    parameters,
    credentials: { ctxflowApi: credential },
    ...settings,
  };
}

/** The prompt of each vector in `prompts`, as ctxflow would give it. */
function promptStub(prompts: Map<string, Assignment>): Stub {
  return (path) => {
    const name = decodeURIComponent(path.replace('/v1/prompts/', ''));
    const vector = prompts.get(name);
    if (!vector) return undefined;
    const variants = vector.variants.map((v) => ({ ...v, text: variantText(v.version) }));
    return { name, seed: vector.seed, variants };
  };
}

export async function startScorePromptSuite(options: { binary: string; packageDir: string }) {
  const config = ctxflowConfig();
  const stops: (() => Promise<void>)[] = [];
  async function stop(): Promise<void> {
    for (const close of stops.splice(0).reverse()) await close();
  }

  try {
    const admin = await ctxflowAdmin(config);
    const model = await startStubModel();
    stops.push(model.close);
    // Real ctxflow, but for the prompts of the vectors.
    const stubbed = new Map<string, Assignment>();
    const proxy = await startProxy(config.url, promptStub(stubbed));
    stops.push(proxy.close);
    const n8n = await startN8n(options);
    stops.push(n8n.stop);

    const modelCredential = await n8n.createCredential('stub model', 'openAiApi', {
      apiKey: 'sk-stub',
      url: model.url,
    });
    const credential = (name: string, baseUrl: string) =>
      n8n.createCredential(name, 'ctxflowApi', { baseUrl, apiKey: config.ingestKey });
    const good = await credential('ctxflow', proxy.url);
    // Nothing listens on port 1. The ports of the suite are all in use when the files run together.
    const down = await credential('ctxflow down', 'http://127.0.0.1:1');
    const agent = { model: modelCredential, modelUrl: model.url };

    // Names that no other run has.
    const run = randomUUID().slice(0, 8);
    const names = {
      number: `rating-${run}`,
      like: `solved-${run}`,
      text: `note-${run}`,
      prompt: `support-${run}`,
      run,
    };

    const score = (name: string, parameters: Record<string, unknown>, settings?: Record<string, unknown>) =>
      ctxflowNode(name, good, { resource: 'score', operation: 'create', ...parameters }, settings);
    const variables = { values: [{ name: 'product', value: '={{ $json.body.product }}' }] };
    const prompt = (to: Reference, parameters: Record<string, unknown>) =>
      ctxflowNode('Prompt', to, { resource: 'prompt', operation: 'get', ...parameters });
    const record = (recordOptions: Record<string, unknown>) =>
      ctxflowNode('ctxflow', good, {
        resource: 'turn',
        operation: 'record',
        question: "={{ $('Webhook').first().json.body.q }}",
        conversationId: "={{ $('Webhook').first().json.body.conversationId }}",
        options: recordOptions,
      });

    async function create(prefix: string, build: (path: string) => Record<string, unknown>) {
      const path = `${prefix}-${run}`;
      return { path, id: await n8n.createWorkflow(build(path)) };
    }
    const refused = (path: string, settings?: Record<string, unknown>) =>
      splitWorkflow(
        path,
        'body.items',
        score('Score', { scoreField: '={{ $json.field }}', valueType: 'number', numberValue: 0.5 }, settings),
      );
    const workflows = {
      scores: await create('spa1', (path) =>
        agentChainWorkflow(path, agent, {
          systemMessage: 'You are support.',
          after: [
            record({}),
            score('Rate', {
              scoreField: names.number,
              valueType: 'number',
              numberValue: 0.75,
              scoreOptions: { comment: 'Good enough', author: 'user-7' },
            }),
            score('Solved', {
              scoreField: names.like,
              valueType: 'like',
              likeValue: false,
              scoreOptions: { source: 'api' },
            }),
            score('Note', { scoreField: names.text, valueType: 'text', textValue: 'Asked again' }),
          ],
        }),
      ),
      refusedContinue: await create('spa2-continue', (path) =>
        refused(path, { onError: 'continueRegularOutput' }),
      ),
      refusedStop: await create('spa2-stop', (path) => refused(path)),
      prompted: await create('spa3', (path) =>
        agentChainWorkflow(path, agent, {
          before: prompt(good, {
            promptName: names.prompt,
            promptKey: '={{ $json.body.conversationId }}',
            variables,
          }),
          systemMessage: '={{ $json.ctxflow.prompt.text }}',
          after: [
            record({
              promptName: "={{ $('Prompt').first().json.ctxflow.prompt.name }}",
              promptVersion: "={{ $('Prompt').first().json.ctxflow.prompt.version }}",
            }),
          ],
        }),
      ),
      vectors: await create('spa4', (path) =>
        splitWorkflow(
          path,
          'body.cases',
          prompt(good, { promptName: '={{ $json.name }}', promptKey: '={{ $json.key }}' }),
        ),
      ),
      fallback: await create('spa5-fallback', (path) =>
        chainWorkflow(
          path,
          prompt(down, {
            promptName: names.prompt,
            variables,
            promptOptions: { fallbackText: 'Fallback for {{ product }}.' },
          }),
        ),
      ),
      noFallback: await create('spa5-none', (path) =>
        chainWorkflow(path, prompt(down, { promptName: names.prompt, variables })),
      ),
    };

    const ctxflow = ctxflowReader(config);
    return { n8n, model, admin, ctxflow, config, names, stubbed, workflows, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export type ScorePromptSuite = Awaited<ReturnType<typeof startScorePromptSuite>>;
