/**
 * Start and stop what the Link tests need: an n8n that exports its traces straight to
 * ctxflow, and one that does not. Only the requests of the node go through the proxy.
 */
import { ctxflowConfig } from './config.mts';
import { ctxflowReader } from './ctxflow.mts';
import { PACKAGE_NAME, startN8n, type N8n, type N8nOptions } from './n8n.mts';
import { startProxy } from './proxy.mts';
import { startStubModel } from './stub-model.mts';
import { agentWorkflow, type AgentShape } from './workflows.mts';

const WORKFLOWS: Record<string, AgentShape> = {
  'link-one': { calculator: true },
  'link-loop': { calculator: true, items: 'loop', userPerItem: true },
  'link-many': { calculator: true, items: 'many' },
};

export async function startLinkSuite(options: { binary: string; packageDir: string }) {
  const config = ctxflowConfig();
  const stops: (() => Promise<void>)[] = [];
  async function stop(): Promise<void> {
    for (const close of stops.splice(0).reverse()) await close();
  }

  try {
    const model = await startStubModel();
    stops.push(model.close);
    const proxy = await startProxy(config.url);
    stops.push(proxy.close);

    async function start(n8nOptions: N8nOptions, workflows: Record<string, AgentShape>): Promise<N8n> {
      const n8n = await startN8n(n8nOptions);
      stops.push(n8n.stop);
      const modelCredential = await n8n.createCredential('stub model', 'openAiApi', {
        apiKey: 'sk-stub',
        url: model.url,
      });
      const credential = await n8n.createCredential('ctxflow', 'ctxflowApi', {
        baseUrl: proxy.url,
        apiKey: config.ingestKey,
      });
      for (const [path, shape] of Object.entries(workflows)) {
        await n8n.createWorkflow(
          agentWorkflow(
            {
              model: modelCredential,
              modelUrl: model.url,
              // Link has no question and no answer.
              record: (settings) => ({
                id: 'ctxflow',
                name: 'ctxflow',
                type: `${PACKAGE_NAME}.ctxflow`,
                typeVersion: 1,
                position: [0, 0],
                parameters: {
                  resource: 'turn',
                  operation: 'link',
                  conversationId: settings.conversationId,
                  options: settings.options ?? {},
                },
                credentials: { ctxflowApi: credential },
              }),
            },
            path,
            shape,
          ),
        );
      }
      return n8n;
    }

    // Wait for both, also when one fails, so that the stop finds every process.
    const started = await Promise.allSettled([
      start({ ...options, otel: { endpoint: config.url, key: config.ingestKey } }, WORKFLOWS),
      start(options, { 'link-silent': { calculator: true } }),
    ]);
    const [exporting, silent] = started.map((result) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    }) as [N8n, N8n];

    /** How many times the node has sent spans. */
    const sends = () => proxy.requests.filter((r) => r.path === '/v1/traces').length;
    return { exporting, silent, sends, ctxflow: ctxflowReader(config), stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export type LinkSuite = Awaited<ReturnType<typeof startLinkSuite>>;
