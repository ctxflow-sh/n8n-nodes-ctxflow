/** Start and stop what the pipeline run tests need: one n8n and its workflows. */
import { randomUUID } from 'node:crypto';
import { ctxflowConfig } from './config.mts';
import { ctxflowReader } from './ctxflow.mts';
import { PACKAGE_NAME, startN8n, type Reference } from './n8n.mts';
import { startProxy } from './proxy.mts';
import { startStubModel } from './stub-model.mts';
import { agentWorkflow, branchWorkflow, failingWorkflow, type WorkflowNode } from './workflows.mts';

function ctxflowNode(credential: Reference, parameters: Record<string, unknown>): WorkflowNode {
  return {
    id: 'ctxflow',
    name: 'ctxflow',
    type: `${PACKAGE_NAME}.ctxflow`,
    typeVersion: 1,
    position: [0, 0],
    parameters,
    credentials: { ctxflowApi: credential },
  };
}

export interface Workflow {
  /** Webhook path and name of the workflow, its own for each run of the suite. */
  name: string;
  id: string;
}

export async function startWorkflowSuite(options: { binary: string; packageDir: string }) {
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
    const n8n = await startN8n(options);
    stops.push(n8n.stop);

    const modelCredential = await n8n.createCredential('stub model', 'openAiApi', {
      apiKey: 'sk-stub',
      url: model.url,
    });
    const credential = await n8n.createCredential('ctxflow', 'ctxflowApi', {
      baseUrl: proxy.url,
      apiKey: config.ingestKey,
    });
    const run = randomUUID().slice(0, 8);
    const workflowRecord = ctxflowNode(credential, {
      resource: 'workflow',
      operation: 'record',
      options: {},
    });
    /** Turn > Record with Include Workflow Steps, after the agent. */
    const bindings = {
      model: modelCredential,
      modelUrl: model.url,
      record: (settings: { question: string; conversationId: string; options?: Record<string, unknown> }) =>
        ctxflowNode(credential, {
          resource: 'turn',
          operation: 'record',
          question: settings.question,
          conversationId: settings.conversationId,
          options: { ...settings.options, includeWorkflowSteps: true },
        }),
    };

    async function create(
      prefix: string,
      build: (name: string) => Record<string, unknown>,
    ): Promise<Workflow> {
      const name = `${prefix}-${run}`;
      return { name, id: await n8n.createWorkflow(build(name)) };
    }
    const workflows = {
      branch: await create('wfa-branch', (name) => branchWorkflow(name, workflowRecord)),
      agent: await create('wfa-agent', (name) => agentWorkflow(bindings, name, { calculator: true })),
      loop: await create('wfa-loop', (name) =>
        agentWorkflow(bindings, name, { calculator: true, items: 'loop' }),
      ),
      failing: await create('wfa-failing', (name) => failingWorkflow(name, workflowRecord)),
    };

    return { n8n, model, proxy, ctxflow: ctxflowReader(config), config, workflows, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export type WorkflowSuite = Awaited<ReturnType<typeof startWorkflowSuite>>;
