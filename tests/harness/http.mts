/** Local HTTP servers and ports of the harness. */
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { gunzipSync } from 'node:zlib';

const FIRST_PORT = 5720;
const LAST_PORT = 5739;
const taken = new Set<number>();

async function isFree(port: number): Promise<boolean> {
  const socket = createSocket();
  return new Promise((resolve) => {
    socket.once('error', () => resolve(false));
    socket.listen(port, '127.0.0.1', () => socket.close(() => resolve(true)));
  });
}

/**
 * Hold a port against the other test files, which run at the same time in other processes.
 * The lock is a socket in the abstract namespace of Linux: it goes away with the process.
 */
async function lock(port: number): Promise<boolean> {
  const socket = createSocket();
  socket.unref();
  return new Promise((resolve) => {
    socket.once('error', () => resolve(false));
    socket.listen(`\0ctxflow-n8n-test-port-${port}`, () => resolve(true));
  });
}

/** Reserve a free port of the range of the suite. */
export async function freePort(): Promise<number> {
  for (let port = FIRST_PORT; port <= LAST_PORT; port += 1) {
    if (taken.has(port)) continue;
    // Before the first wait, so that two calls of one process never get the same port.
    taken.add(port);
    if ((await lock(port)) && (await isFree(port))) return port;
  }
  throw new Error(`No free port in ${FIRST_PORT}-${LAST_PORT}`);
}

export async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  return request.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
}

export interface LocalServer {
  url: string;
  close(): Promise<void>;
}

export async function listen(
  handler: Parameters<typeof createServer>[1],
): Promise<LocalServer> {
  const server: Server = createServer(handler);
  const port = await freePort();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
