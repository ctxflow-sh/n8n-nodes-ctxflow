/** Proxy between the node and ctxflow that records the OTLP requests. */
import { listen, readBody, type LocalServer } from './http.mts';

export interface AttributeValue {
  stringValue?: string;
  intValue?: string | number;
  boolValue?: boolean;
  doubleValue?: number;
  arrayValue?: { values?: AttributeValue[] };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string | number;
  endTimeUnixNano: string | number;
  attributes?: { key: string; value: AttributeValue }[];
  status?: { code?: number; message?: string };
}

export interface OtlpRequest {
  resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[];
}

export interface RecordedRequest {
  path: string;
  raw: string;
}

export interface RecordingProxy extends LocalServer {
  requests: RecordedRequest[];
  /** The requests that hold the trace, as sent. */
  rawOf(traceId: string): string[];
  spansOf(traceId: string): OtlpSpan[];
}

function spansIn(raw: string): OtlpSpan[] {
  const body = JSON.parse(raw) as OtlpRequest;
  return body.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
}

/** The value of a string, integer or string list attribute, integers as text. */
export function attribute(span: OtlpSpan, key: string): string | string[] | undefined {
  const value = span.attributes?.find((a) => a.key === key)?.value;
  if (value?.arrayValue) return (value.arrayValue.values ?? []).map((v) => v.stringValue ?? '');
  return value?.intValue === undefined ? value?.stringValue : String(value.intValue);
}

/** A `GET` that the proxy answers itself: the body, or undefined to pass the request on. */
export type Stub = (path: string) => unknown;

export async function startProxy(target: string, stub?: Stub): Promise<RecordingProxy> {
  const requests: RecordedRequest[] = [];
  const server = await listen(async (request, response) => {
    const body = await readBody(request);
    const path = request.url ?? '/';
    if (request.method === 'POST') requests.push({ path, raw: body.toString() });
    const stubbed = request.method === 'GET' ? stub?.(path) : undefined;
    if (stubbed !== undefined) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(stubbed));
      return;
    }
    const headers: Record<string, string> = {};
    for (const name of ['authorization', 'content-type', 'user-agent']) {
      const value = request.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    try {
      const upstream = await fetch(`${target}${path}`, {
        method: request.method,
        headers,
        body: request.method === 'POST' ? new Uint8Array(body) : undefined,
      });
      response.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
      });
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      response.writeHead(502).end();
    }
  });
  const traces = () => requests.filter((r) => r.path === '/v1/traces');
  return {
    ...server,
    requests,
    rawOf: (traceId) =>
      traces()
        .filter((r) => spansIn(r.raw).some((s) => s.traceId === traceId))
        .map((r) => r.raw),
    spansOf: (traceId) =>
      traces()
        .flatMap((r) => spansIn(r.raw))
        .filter((s) => s.traceId === traceId),
  };
}
