/** What only an admin of ctxflow can do: create score fields and prompts, and list the scores. */
import { adminConfig, type CtxflowConfig } from './config.mts';

export type ValueType = 'number' | 'like' | 'text';

export interface Score {
  field: string;
  valueType: ValueType;
  number: number | null;
  like: boolean | null;
  text: string | null;
  comment: string | null;
  source: string;
  author: string;
  traceId: string | null;
  spanId: string | null;
}

/** Sign in once: ctxflow limits how often one may. */
export async function ctxflowAdmin(config: CtxflowConfig) {
  const api = `${config.url}/api/v1`;
  const signIn = await fetch(`${api}/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: config.url },
    body: JSON.stringify(adminConfig()),
  });
  if (!signIn.ok) throw new Error(`ctxflow sign in: ${signIn.status}`);
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');

  async function call<T>(path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${api}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', origin: config.url, cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`ctxflow ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  async function projectOfEnvironment(): Promise<string> {
    for (const project of await call<{ id: string }[]>('/projects')) {
      const environments = await call<{ id: string }[]>(`/projects/${project.id}/environments`);
      if (environments.some((e) => e.id === config.environmentId)) return project.id;
    }
    throw new Error('no project has the environment of the suite');
  }

  const projectId = await projectOfEnvironment();
  const project = `/projects/${projectId}`;
  const environment = `${project}/environments/${config.environmentId}`;

  return {
    async createScoreField(name: string, valueType: ValueType): Promise<void> {
      await call(`${project}/score-configs`, { name, valueType });
    },
    /** Create a prompt whose published version is the last of these texts. */
    async publishPrompt(name: string, texts: [string, ...string[]]): Promise<number> {
      const [first, ...rest] = texts;
      const { id } = await call<{ id: string }>(`${project}/prompts`, { name, text: first });
      for (const text of rest) await call(`${project}/prompts/${id}/versions`, { text });
      const version = texts.length;
      await call(`${environment}/prompts/${id}/rollouts`, { variants: [{ version, weight: 100 }] });
      return version;
    },
    async scores(traceId: string): Promise<Score[]> {
      const page = await call<{ items: Score[] }>(`${environment}/scores?traceId=${traceId}`);
      return page.items;
    },
  };
}
