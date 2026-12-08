import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  createElectronRuntimeFetch,
  type ElectronClientRequestLike,
  type ElectronClientRequestOptions,
  type ElectronNetLike,
} from './electron-net-fetch';

class FakeClientRequest extends EventEmitter implements ElectronClientRequestLike {
  readonly headers = new Map<string, string>();
  readonly chunks: Buffer[] = [];
  ended = false;
  aborted = false;

  setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  write(chunk: Buffer | string): void {
    this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }

  end(): void {
    this.ended = true;
    this.emit('ended');
  }

  abort(): void {
    this.aborted = true;
    this.emit('aborted');
  }
}

test('createElectronRuntimeFetch delegates non-manual requests to net.fetch and handles manual 307 redirects via net.request', async () => {
  const fetchCalls: Array<{ input: unknown; init: unknown }> = [];
  const requestLog: Array<{ opts: ElectronClientRequestOptions; req: FakeClientRequest }> = [];

  const netMock: ElectronNetLike = {
    async fetch(input, init) {
      fetchCalls.push({ input, init });
      return new Response(JSON.stringify({ via: 'net.fetch' }), { status: 200 });
    },
    request(opts) {
      const req = new FakeClientRequest();
      requestLog.push({ opts, req });
      req.once('ended', () => {
        if (opts.url === 'https://api.minimaxi.com/oauth/code') {
          req.emit('redirect', 307, 'POST', 'https://account.minimaxi.com/oauth2/device/code', {
            'x-trace-id': ['trace-1'],
          });
          // Simulate Electron emitting an abort error after request.abort() inside redirect handler.
          req.emit('error', new Error('ERR_ABORTED'));
          return;
        }
        const stream = Readable.from([Buffer.from(JSON.stringify({ user_code: 'ABCD-1234' }))]);
        const incoming = Object.assign(stream, {
          statusCode: 200,
          statusMessage: 'OK',
          headers: { 'content-type': ['application/json'] },
        });
        req.emit('response', incoming);
      });
      return req;
    },
  };

  const runtimeFetch = createElectronRuntimeFetch(netMock);

  // 1. Default / follow requests pass through to net.fetch unchanged.
  const followRes = await runtimeFetch('https://example.com/ok');
  assert.equal(followRes.status, 200);
  assert.equal(fetchCalls.length, 1);
  assert.equal(requestLog.length, 0);

  // 2. Manual redirect POST request uses net.request, returns 307 + Location, and never double-settles.
  const redirectRes = await runtimeFetch('https://api.minimaxi.com/oauth/code', {
    method: 'POST',
    redirect: 'manual',
    credentials: 'omit',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: 'client_id=test&response_type=code',
  });
  assert.equal(redirectRes.status, 307);
  assert.equal(redirectRes.headers.get('location'), 'https://account.minimaxi.com/oauth2/device/code');
  assert.equal(redirectRes.headers.get('x-trace-id'), 'trace-1');
  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0]!.opts.redirect, 'manual');
  assert.equal(requestLog[0]!.opts.method, 'POST');
  assert.equal(requestLog[0]!.opts.credentials, 'omit');
  assert.equal(requestLog[0]!.opts.useSessionCookies, false);
  assert.equal(Buffer.concat(requestLog[0]!.req.chunks).toString('utf8'), 'client_id=test&response_type=code');
  assert.equal(requestLog[0]!.req.aborted, true);

  // 3. Follow-up manual request with URLSearchParams body streams normal 200 JSON response.
  const okRes = await runtimeFetch('https://account.minimaxi.com/oauth2/device/code', {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ client_id: 'test' }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { user_code: 'ABCD-1234' });
  assert.equal(requestLog[1]!.req.headers.get('content-type'), 'application/x-www-form-urlencoded;charset=UTF-8');
  assert.equal(Buffer.concat(requestLog[1]!.req.chunks).toString('utf8'), 'client_id=test');
});

test('createElectronRuntimeFetch honors pre-aborted and in-flight AbortSignal for manual requests', async () => {
  const createdRequests: FakeClientRequest[] = [];
  const runtimeFetch = createElectronRuntimeFetch({
    async fetch() {
      throw new Error('net.fetch should not be called');
    },
    request() {
      const req = new FakeClientRequest();
      createdRequests.push(req);
      return req;
    },
  });

  // Pre-aborted signal rejects before creating a ClientRequest.
  const preAborted = new AbortController();
  preAborted.abort(new Error('pre-aborted'));
  await assert.rejects(
    () => runtimeFetch('https://api.minimaxi.com/oauth/code', { redirect: 'manual', signal: preAborted.signal }),
    /pre-aborted/,
  );
  assert.equal(createdRequests.length, 0);

  // In-flight abort rejects and aborts the active ClientRequest.
  const inflight = new AbortController();
  const pending = runtimeFetch('https://api.minimaxi.com/oauth/code', {
    method: 'POST',
    redirect: 'manual',
    signal: inflight.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(createdRequests.length, 1);
  inflight.abort(new Error('cancelled-in-flight'));
  await assert.rejects(() => pending, /cancelled-in-flight/);
  assert.equal(createdRequests[0]!.aborted, true);
});
