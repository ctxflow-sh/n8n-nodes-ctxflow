/** One n8n for the run, with the built package installed as a community package. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { freePort } from './http.mts';

export const PACKAGE_NAME = '@ctxflow/n8n-nodes-observer';
const START_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 10_000;
const WEBHOOK_TIMEOUT_MS = 15_000;

export interface Reference {
  id: string;
  name: string;
}

export interface N8n {
  createCredential(name: string, type: string, data: Record<string, unknown>): Promise<Reference>;
  /** Create and activate a workflow. Gives its id. */
  createWorkflow(workflow: Record<string, unknown>): Promise<string>;
  /** The newest execution of the workflow, once it has finished. */
  lastExecution(workflowId: string): Promise<Execution>;
  /** Call a production webhook and return the items of the last node. */
  webhook(path: string, body: unknown): Promise<Record<string, unknown>[]>;
  stop(): Promise<void>;
}

/** Copy what a published package holds into the community node folder of n8n. */
async function install(packageDir: string, userFolder: string): Promise<void> {
  const target = join(userFolder, '.n8n', 'nodes', 'node_modules', PACKAGE_NAME);
  await mkdir(target, { recursive: true });
  await cp(join(packageDir, 'package.json'), join(target, 'package.json'));
  await cp(join(packageDir, 'dist'), join(target, 'dist'), { recursive: true });
}

function signal(child: ChildProcess, name: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    // The group holds n8n and the runners it started.
    process.kill(-child.pid, name);
  } catch {
    // Already gone.
  }
}

export interface N8nOptions {
  binary: string;
  packageDir: string;
  /** Export the traces of n8n: base URL of the receiver, without `/v1/traces`, and its key. */
  otel?: { endpoint: string; key: string };
}


export interface Execution {
  status: string;
  /** The last node that ran: the failed one when the execution failed. */
  failedNode: string | undefined;
  /** Message and description of the error; empty without one. */
  error: string;
  /** Everything that n8n saved of the execution. */
  raw: string;
}

/**
 * Read the `flatted` format of n8n: an array whose first entry is the value, where a string
 * inside an object or array is the index of another entry.
 */
function unflatten(text: string): unknown {
  const entries = JSON.parse(text) as unknown[];
  const seen = new Map<number, unknown>();
  function read(index: number): unknown {
    const entry = entries[index];
    if (entry === null || typeof entry !== 'object') return entry;
    const known = seen.get(index);
    if (known !== undefined) return known;
    const copy: Record<string, unknown> = Array.isArray(entry) ? ([] as never) : {};
    seen.set(index, copy);
    for (const [key, value] of Object.entries(entry)) {
      copy[key] = typeof value === 'string' ? read(Number(value)) : value;
    }
    return copy;
  }
  return read(0);
}
export async function startN8n(options: N8nOptions): Promise<N8n> {
  const userFolder = await mkdtemp(join(tmpdir(), 'ctxflow-n8n-test-'));
  await install(options.packageDir, userFolder);
  const port = await freePort();
  const brokerPort = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let log = '';
  // A closed list, so that no setting or key of the caller reaches n8n.
  const child = spawn(options.binary, ['start'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: userFolder,
      N8N_USER_FOLDER: userFolder,
      N8N_PORT: String(port),
      N8N_LISTEN_ADDRESS: '127.0.0.1',
      N8N_RUNNERS_ENABLED: 'false',
      N8N_RUNNERS_BROKER_PORT: String(brokerPort),
      N8N_SECURE_COOKIE: 'false',
      N8N_DIAGNOSTICS_ENABLED: 'false',
      N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
      N8N_TEMPLATES_ENABLED: 'false',
      N8N_PERSONALIZATION_ENABLED: 'false',
      ...(options.otel && {
        N8N_OTEL_ENABLED: 'true',
        // Send the spans soon: the default batch waits 5 s.
        OTEL_BSP_SCHEDULE_DELAY: '500',
        N8N_OTEL_EXPORTER_OTLP_ENDPOINT: options.otel.endpoint,
        N8N_OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${options.otel.key}`,
      }),
    },
  });
  const collect = (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-20_000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const exited = once(child, 'exit');
  const killOnExit = () => signal(child, 'SIGKILL');
  process.once('exit', killOnExit);

  async function stop(): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      signal(child, 'SIGTERM');
      const timer = setTimeout(() => signal(child, 'SIGKILL'), STOP_TIMEOUT_MS);
      await exited;
      clearTimeout(timer);
    }
    signal(child, 'SIGKILL');
    process.off('exit', killOnExit);
    await rm(userFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  let cookie = '';
  async function rest<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${url}/rest${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`n8n POST ${path}: ${response.status} ${text.slice(0, 500)}`);
    cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? cookie;
    return (JSON.parse(text) as { data: T }).data;
  }

  async function get<T>(path: string): Promise<T> {
    const response = await fetch(`${url}/rest${path}`, { headers: { cookie } });
    if (!response.ok) throw new Error(`n8n GET ${path}: ${response.status}`);
    return ((await response.json()) as { data: T }).data;
  }

  try {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      const ready = await fetch(`${url}/healthz/readiness`).then((r) => r.ok, () => false);
      if (ready) break;
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`n8n did not start:\n${log}`);
      }
      await sleep(250);
    }
    await rest('/owner/setup', {
      email: 'owner@example.com',
      firstName: 'Test',
      lastName: 'Owner',
      password: 'Test-password-1',
    });
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    stop,
    async createCredential(name, type, data) {
      const created = await rest<{ id: string }>('/credentials', { name, type, data });
      return { id: created.id, name };
    },
    async createWorkflow(workflow) {
      const created = await rest<{ id: string; versionId: string }>('/workflows', workflow);
      await rest(`/workflows/${created.id}/activate`, { versionId: created.versionId });
      return created.id;
    },
    async lastExecution(workflowId) {
      const deadline = Date.now() + WEBHOOK_TIMEOUT_MS;
      const filter = encodeURIComponent(JSON.stringify({ workflowId }));
      for (;;) {
        const list = await get<{ results: { id: string; status: string }[] }>(
          `/executions?filter=${filter}&limit=1`,
        );
        const [newest] = list.results;
        if (newest && newest.status !== 'new' && newest.status !== 'running') {
          const { data } = await get<{ data: string }>(`/executions/${newest.id}`);
          const { resultData } = unflatten(data) as {
            resultData: { error?: { message?: string; description?: string }; lastNodeExecuted?: string };
          };
          return {
            status: newest.status,
            failedNode: resultData.lastNodeExecuted,
            error: [resultData.error?.message, resultData.error?.description].filter(Boolean).join(' '),
            raw: data,
          };
        }
        if (Date.now() > deadline) throw new Error(`no finished execution of workflow ${workflowId}`);
        await sleep(100);
      }
    },
    async webhook(path, body) {
      // n8n registers a webhook shortly after the activation. A 404 means that nothing ran.
      const deadline = Date.now() + WEBHOOK_TIMEOUT_MS;
      let response: Response;
      for (;;) {
        response = await fetch(`${url}/webhook/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(45_000),
        });
        if (response.status !== 404 || Date.now() > deadline) break;
        await response.body?.cancel();
        await sleep(100);
      }
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`webhook ${path}: ${response.status} ${text.slice(0, 500)}\n${log.slice(-2000)}`);
      }
      return JSON.parse(text) as Record<string, unknown>[];
    },
  };
}
