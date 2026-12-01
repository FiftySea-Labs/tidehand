import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { dirname } from 'node:path';
import { HostError, type Data } from '../../shared/host';

const MAX_CONTROL_BODY_BYTES = 64 * 1024;

export interface ControlSocketHandlers {
  getStatus(): Promise<unknown>;
  startPairing(input: Data): Promise<unknown>;
  cancelPairing(input: Data): Promise<unknown>;
  listPendingPairings(): Promise<unknown>;
  decidePairing(input: Data): Promise<unknown>;
  listDevices(): Promise<unknown>;
  revokeDevice(input: Data): Promise<unknown>;
  listModels(): Promise<unknown>;
  addApiKeyModel(input: Data): Promise<unknown>;
  configureDirect(input: Data): Promise<unknown>;
}

export interface ControlSocketHandle {
  socketPath: string;
  close(): Promise<void>;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<Data> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_CONTROL_BODY_BYTES) {
      throw new HostError('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HostError('INVALID_INPUT');
    }
    return parsed as Data;
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError('INVALID_INPUT');
  }
}

/**
 * Starts the owner-only Unix domain socket control plane (`<dataDir>/control.sock`, mode `0600`).
 * Never binds TCP or exposes credentials; refuses pre-existing non-socket files at `socketPath`.
 */
export async function startControlSocket(
  socketPath: string,
  handlers: ControlSocketHandlers,
): Promise<ControlSocketHandle> {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(dirname(socketPath), 0o700);
  }
  // Use lstatSync directly (catching ENOENT) so dangling symlinks are also rejected.
  try {
    const stat = lstatSync(socketPath);
    if (!stat.isSocket()) {
      throw new Error(`CONTROL_SOCKET_PATH_NOT_SOCKET:${socketPath}`);
    }
    rmSync(socketPath, { force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://control.local');
      const method = (req.method ?? 'GET').toUpperCase();
      try {
        if (method === 'GET' && url.pathname === '/v1/status') {
          writeJson(res, 200, { ok: true, value: await handlers.getStatus() });
          return;
        }
        if (method === 'POST' && url.pathname === '/v1/pair/start') {
          const body = await readJsonBody(req);
          writeJson(res, 200, { ok: true, value: await handlers.startPairing(body) });
          return;
        }
        if (method === 'POST' && url.pathname === '/v1/pair/cancel') {
          const body = await readJsonBody(req);
          writeJson(res, 200, { ok: true, value: await handlers.cancelPairing(body) });
          return;
        }
        if (method === 'GET' && url.pathname === '/v1/pair/pending') {
          writeJson(res, 200, { ok: true, value: await handlers.listPendingPairings() });
          return;
        }
        if (method === 'POST' && url.pathname === '/v1/pair/decide') {
          const body = await readJsonBody(req);
          writeJson(res, 200, { ok: true, value: await handlers.decidePairing(body) });
          return;
        }
        if (method === 'GET' && url.pathname === '/v1/devices') {
          writeJson(res, 200, { ok: true, value: await handlers.listDevices() });
          return;
        }
        if (method === 'POST' && url.pathname === '/v1/devices/revoke') {
          const body = await readJsonBody(req);
          writeJson(res, 200, { ok: true, value: await handlers.revokeDevice(body) });
          return;
        }
        if (method === 'GET' && url.pathname === '/v1/models') {
          writeJson(res, 200, { ok: true, value: await handlers.listModels() });
          return;
        }
        if (method === 'POST' && url.pathname === '/v1/models/add-key') {
          const body = await readJsonBody(req);
          writeJson(res, 200, { ok: true, value: await handlers.addApiKeyModel(body) });
          return;
        }
        if (method === 'POST' && url.pathname === '/v1/direct/configure') {
          const body = await readJsonBody(req);
          writeJson(res, 200, { ok: true, value: await handlers.configureDirect(body) });
          return;
        }
        writeJson(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
      } catch (err) {
        if (err instanceof HostError) {
          const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
          writeJson(res, status, { ok: false, error: { code: err.code, details: err.details } });
          return;
        }
        writeJson(res, 500, {
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) },
        });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  if (process.platform !== 'win32') {
    chmodSync(socketPath, 0o600);
  }

  return {
    socketPath,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        if (existsSync(socketPath) && lstatSync(socketPath).isSocket()) {
          rmSync(socketPath, { force: true });
        }
      } catch {
        // Ignore cleanup race.
      }
    },
  };
}

/** Sends a JSON request to the running headless server over its Unix control socket. */
export async function callControlSocket<T = unknown>(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs = 10_000,
): Promise<T> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise<T>((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(payload)),
            }
          : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text) as { ok?: boolean; value?: T; error?: { code?: string; message?: string } };
            if (!parsed.ok) {
              reject(new Error(parsed.error?.code ?? parsed.error?.message ?? `CONTROL_HTTP_${res.statusCode}`));
              return;
            }
            resolve(parsed.value as T);
          } catch {
            reject(new Error(`CONTROL_INVALID_RESPONSE_${res.statusCode}`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('CONTROL_SOCKET_TIMEOUT'));
    });
    req.on('error', (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}
