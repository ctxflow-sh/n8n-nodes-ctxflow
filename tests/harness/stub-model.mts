/**
 * Stub of the OpenAI API: calls every tool once, then answers.
 *
 * A tag `#<n>` in the last user message marks an item: tool arguments, answer and token
 * counts depend on it, so that each turn can be told apart in ctxflow.
 * A message with `boom` is refused. With `twice` the tools are called in two rounds.
 * With `explodes` the tools are asked for and the call after them is refused.
 */
import type { ServerResponse } from 'node:http';
import { listen, readBody, type LocalServer } from './http.mts';

/** Time of each chat answer, so that the parts of a turn are apart in time. */
export const MODEL_DELAY_MS = 200;

/** Model of the outer agent and of a sub-agent. */
export const MODEL = 'gpt-4o-mini';
export const SUB_MODEL = 'gpt-4o';
export const RESPONSE_SUFFIX = '-2024-07-18';

interface Usage {
  input: number;
  output: number;
}

/** Tokens of the call that asks for the tools and of the call that answers. */
export function usageOf(model: string, tag: number): { tools: Usage; answer: Usage } {
  return model === SUB_MODEL
    ? { tools: { input: 51 + tag, output: 13 }, answer: { input: 97 + tag, output: 17 } }
    : { tools: { input: 40 + tag, output: 9 }, answer: { input: 88 + tag, output: 11 } };
}

/** Large, so that the arguments and results of the calculator cannot occur by chance. */
export const CALCULATOR_OFFSET = 918_273_645_000;

export function answerOf(tag: number): string {
  return `SENTINEL-ANSWER #${tag}`;
}

interface ChatMessage {
  role: string;
  content?: string | { type: string; text?: string }[] | null;
}

interface ChatRequest {
  model: string;
  messages?: ChatMessage[];
  tools?: { function: { name: string } }[];
  stream?: boolean;
  input?: unknown;
  encoding_format?: string;
}

function textOf(message: ChatMessage | undefined): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return (content ?? []).map((part) => part.text ?? '').join('');
}

function argumentsOf(tool: string, tag: number, round: number): string {
  // An argument called `tool`, which must not be taken for the name of the tool.
  if (/lookup/i.test(tool)) return JSON.stringify({ tool: `SENTINEL-TOOL-ARG-${round}-item-${tag}` });
  if (/calculator/i.test(tool)) return JSON.stringify({ input: `${tag}+${CALCULATOR_OFFSET}` });
  if (/researcher/i.test(tool)) return JSON.stringify({ input: `research #${tag + 1000}` });
  return JSON.stringify({ input: `SENTINEL-ARGS warranty #${tag}` });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function chat(request: ChatRequest, response: ServerResponse): void {
  const messages = request.messages ?? [];
  const lastUser = textOf(messages.findLast((message) => message.role === 'user'));
  const tag = Number(/#(\d+)/.exec(lastUser)?.[1] ?? 0);
  const tools = (request.tools ?? []).map((tool) => tool.function.name);
  const lastUserAt = messages.findLastIndex((message) => message.role === 'user');
  const round = messages.slice(lastUserAt + 1).filter((message) => message.role === 'tool').length;
  const rounds = lastUser.includes('twice') ? 2 : 1;
  if (JSON.stringify(messages).includes('boom') || (lastUser.includes('explodes') && round > 0)) {
    send(response, 400, {
      error: { message: 'model refused SENTINEL-ERROR', type: 'invalid_request_error' },
    });
    return;
  }
  const callTools = tools.length > 0 && round < rounds;
  const usage = usageOf(request.model, tag)[callTools ? 'tools' : 'answer'];
  const message = callTools
    ? {
        role: 'assistant',
        content: null,
        tool_calls: tools.map((name, index) => ({
          index,
          id: `call_${tag}_${index}_${round}`,
          type: 'function',
          function: { name, arguments: argumentsOf(name, tag, round) },
        })),
      }
    : { role: 'assistant', content: answerOf(tag) };
  const finish = callTools ? 'tool_calls' : 'stop';
  const base = { id: 'chatcmpl-stub', created: 1, model: `${request.model}${RESPONSE_SUFFIX}` };
  const tokens = {
    prompt_tokens: usage.input,
    completion_tokens: usage.output,
    total_tokens: usage.input + usage.output,
  };
  if (!request.stream) {
    send(response, 200, {
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: tokens,
    });
    return;
  }
  const chunk = { ...base, object: 'chat.completion.chunk' };
  const chunks = [
    { ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    { ...chunk, choices: [], usage: tokens },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`);
}

function embeddings(request: ChatRequest, response: ServerResponse): void {
  const inputs = Array.isArray(request.input) ? request.input : [request.input];
  const vector = new Float32Array(8).fill(0.1);
  const embedding =
    request.encoding_format === 'base64'
      ? Buffer.from(vector.buffer).toString('base64')
      : Array.from(vector);
  send(response, 200, {
    object: 'list',
    model: request.model,
    data: inputs.map((_, index) => ({ object: 'embedding', index, embedding })),
    usage: { prompt_tokens: 5, total_tokens: 5 },
  });
}

export interface StubModel extends LocalServer {
  /** Bodies of the chat requests, in order. */
  chats: ChatRequest[];
  /** Paths, with query, that the HTTP Request Tool asked for. */
  lookups: string[];
}

export async function startStubModel(): Promise<StubModel> {
  const chats: ChatRequest[] = [];
  const lookups: string[] = [];
  const server = await listen(async (request, response) => {
    if (request.method === 'GET') {
      if (request.url?.includes('/lookup')) {
        lookups.push(request.url);
        // The result repeats the argument, so that each call has its own.
        const asked = new URL(request.url, 'http://stub').searchParams.get('q');
        send(response, 200, { found: asked });
        return;
      }
      send(response, 200, {
        object: 'list',
        data: [MODEL, SUB_MODEL].map((id) => ({ id, object: 'model' })),
      });
      return;
    }
    const body = JSON.parse((await readBody(request)).toString() || '{}') as ChatRequest;
    if (request.url?.includes('embeddings')) {
      embeddings(body, response);
      return;
    }
    chats.push(body);
    setTimeout(() => chat(body, response), MODEL_DELAY_MS);
  });
  return { ...server, url: `${server.url}/v1`, chats, lookups };
}
