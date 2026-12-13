// Thin stdio <-> Streamable HTTP `/mcp` JSON-RPC forwarder for CLI harnesses
// that require stdio MCP transport. Reads its per-run URL and Bearer token from
// the sibling `tidehand-mcp-bridge-config.json` (mode 0600); all MCP dispatch,
// tool projection, hybrid discovery, and multimodal formatting live in the host.

import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';

const configUrl = new URL('./tidehand-mcp-bridge-config.json', import.meta.url);
const config = JSON.parse(readFileSync(configUrl, 'utf8'));
const ENDPOINT = new URL(config.mcpUrl ?? config.endpoint);
const TOKEN = String(config.token ?? '');

const inFlightRequests = new Map();
const activeHttpReqs = new Set();
let stdinClosed = false;
let contentLengthMode = false;
let stdinBuffer = Buffer.alloc(0);

function send(frame, useLsp = contentLengthMode) {
  if (stdinClosed) return;
  const json = JSON.stringify(frame);
  if (useLsp) {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendTransportError(frame, message, useLsp) {
  if (frame.id === undefined) return;
  if (frame.method === 'tools/call') {
    send(
      { jsonrpc: '2.0', id: frame.id, result: { isError: true, content: [{ type: 'text', text: message }] } },
      useLsp,
    );
    return;
  }
  send({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message } }, useLsp);
}

/**
 * Forwards a single JSON-RPC frame to the loopback `/mcp` server via `node:http`
 * with `timeout: 0` so long human-in-the-loop waits never hit client timeouts.
 */
function forwardToMcp(frame, rawBody, useLsp) {
  const requestKey = frame.id !== undefined && frame.id !== null ? String(frame.id) : undefined;
  const body = Buffer.from(rawBody, 'utf8');
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      activeHttpReqs.delete(req);
      if (requestKey !== undefined && inFlightRequests.get(requestKey) === req) {
        inFlightRequests.delete(requestKey);
      }
      if (err) reject(err);
      else resolve();
    };
    const req = httpRequest(
      {
        hostname: ENDPOINT.hostname,
        port: Number(ENDPOINT.port),
        path: ENDPOINT.pathname + ENDPOINT.search,
        method: 'POST',
        agent: false,
        timeout: 0,
        headers: {
          'content-type': 'application/json',
          'content-length': String(body.length),
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${TOKEN}`,
        },
      },
      (res) => {
        const status = res.statusCode ?? 500;
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        if (status === 202 || status === 204) {
          res.resume();
          res.on('end', () => finish());
          res.on('error', finish);
          return;
        }
        if (contentType.includes('text/event-stream')) {
          let sseBuf = '';
          const flushSse = (final) => {
            const parts = sseBuf.replace(/\r\n/g, '\n').split('\n\n');
            sseBuf = final ? '' : (parts.pop() ?? '');
            for (const block of parts) {
              const data = block
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart())
                .join('\n')
                .trim();
              if (!data) continue;
              try {
                send(JSON.parse(data), useLsp);
              } catch {
                // Ignore malformed SSE frame.
              }
            }
          };
          res.on('data', (chunk) => {
            sseBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            flushSse(false);
          });
          res.on('end', () => {
            flushSse(true);
            finish();
          });
          res.on('error', finish);
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (text) {
            try {
              const parsed = JSON.parse(text);
              if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0') {
                send(parsed, useLsp);
              } else if (status < 200 || status >= 300) {
                sendTransportError(frame, String(parsed?.error || `MCP bridge HTTP ${status}`), useLsp);
              }
            } catch {
              if (status < 200 || status >= 300) {
                sendTransportError(frame, `MCP bridge HTTP ${status}`, useLsp);
              }
            }
          } else if (status < 200 || status >= 300) {
            sendTransportError(frame, `MCP bridge HTTP ${status}`, useLsp);
          }
          finish();
        });
        res.on('error', finish);
      },
    );
    req.setTimeout(0);
    activeHttpReqs.add(req);
    if (requestKey !== undefined) inFlightRequests.set(requestKey, req);
    req.on('error', finish);
    req.end(body);
  });
}

async function dispatchRawMessage(rawText, useLsp) {
  let frame;
  try {
    frame = JSON.parse(rawText);
  } catch {
    return;
  }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
  if (frame.method === 'notifications/cancelled') {
    const cancelId = frame.params?.requestId;
    if (cancelId !== undefined && cancelId !== null) {
      const key = String(cancelId);
      const activeReq = inFlightRequests.get(key);
      if (activeReq) {
        inFlightRequests.delete(key);
        activeReq.destroy(new Error('Request cancelled'));
        return;
      }
    }
  }
  try {
    await forwardToMcp(frame, rawText, useLsp);
  } catch (error) {
    sendTransportError(frame, error instanceof Error ? error.message : 'Tool bridge failed', useLsp);
  }
}

function drainStdinBuffer() {
  while (stdinBuffer.length > 0) {
    let offset = 0;
    while (
      offset < stdinBuffer.length &&
      (stdinBuffer[offset] === 0x0d ||
        stdinBuffer[offset] === 0x0a ||
        stdinBuffer[offset] === 0x20 ||
        stdinBuffer[offset] === 0x09)
    ) {
      offset++;
    }
    if (offset > 0) stdinBuffer = stdinBuffer.subarray(offset);
    if (stdinBuffer.length === 0) return;

    if (stdinBuffer[0] === 0x7b || stdinBuffer[0] === 0x5b) {
      const nl = stdinBuffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = stdinBuffer.subarray(0, nl).toString('utf8').trim();
      stdinBuffer = stdinBuffer.subarray(nl + 1);
      if (line) void dispatchRawMessage(line, false);
      continue;
    }

    let sepIdx = stdinBuffer.indexOf('\r\n\r\n');
    let sepLen = 4;
    if (sepIdx === -1) {
      sepIdx = stdinBuffer.indexOf('\n\n');
      sepLen = 2;
    }
    if (sepIdx === -1) return;
    const headers = stdinBuffer.subarray(0, sepIdx).toString('utf8');
    const match = /^content-length:\s*(\d+)\s*$/im.exec(headers);
    if (!match) {
      stdinBuffer = stdinBuffer.subarray(sepIdx + sepLen);
      continue;
    }
    const bodyLen = Number.parseInt(match[1], 10);
    const bodyStart = sepIdx + sepLen;
    if (stdinBuffer.length < bodyStart + bodyLen) return;
    const payload = stdinBuffer.subarray(bodyStart, bodyStart + bodyLen).toString('utf8');
    stdinBuffer = stdinBuffer.subarray(bodyStart + bodyLen);
    contentLengthMode = true;
    if (payload.trim()) void dispatchRawMessage(payload, true);
  }
}

function onStdinClosed() {
  if (stdinClosed) return;
  stdinClosed = true;
  for (const req of activeHttpReqs) {
    req.destroy(new Error('Parent stdin closed'));
  }
  activeHttpReqs.clear();
  inFlightRequests.clear();
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
  stdinBuffer = stdinBuffer.length > 0 ? Buffer.concat([stdinBuffer, buf]) : buf;
  drainStdinBuffer();
});
process.stdin.on('end', onStdinClosed);
process.stdin.on('close', onStdinClosed);
