#!/usr/bin/env node
/**
 * Zero-dependency Stdio-to-Streamable-HTTP MCP shim for TideHand Outbound MCP Server.
 *
 * Usage:
 *   TIDEHAND_MCP_TOKEN=th_mcp_... node tidehand-mcp.mjs [--discovery <path>] [--token-file <path>]
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const IDEMPOTENT_METHODS = new Set(['initialize', 'ping', 'tools/list', 'notifications/initialized']);
const MAX_RETRY_MS = 20_000;

function parseArgs(argv) {
  let discoveryPath = process.env.TIDEHAND_MCP_DISCOVERY || '';
  let tokenFile = process.env.TIDEHAND_MCP_TOKEN_FILE || '';
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--discovery' && argv[i + 1]) {
      discoveryPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--token-file' && argv[i + 1]) {
      tokenFile = argv[i + 1];
      i += 1;
    }
  }
  if (!discoveryPath) {
    const base =
      process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support', 'TideHand')
        : join(homedir(), '.tidehand');
    discoveryPath = join(base, 'mcp-server', 'discovery.json');
  }
  return { discoveryPath, tokenFile };
}

function readToken(tokenFile) {
  if (process.env.TIDEHAND_MCP_TOKEN?.trim()) return process.env.TIDEHAND_MCP_TOKEN.trim();
  if (tokenFile) return readFileSync(tokenFile, 'utf8').trim();
  return '';
}

function readEndpointUrl(discoveryPath) {
  const raw = readFileSync(discoveryPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(parsed.url)) {
    throw new Error('Invalid TideHand MCP discovery document');
  }
  return parsed.url;
}

function isRetryableRequest(rpc) {
  if (IDEMPOTENT_METHODS.has(rpc.method)) return true;
  if (rpc.method === 'tools/call') {
    const args = rpc.params?.arguments;
    return Boolean(args && typeof args === 'object' && typeof args.requestId === 'string' && args.requestId.trim());
  }
  return false;
}

async function forwardJsonRpc(line, { discoveryPath, token }) {
  let rpc;
  try {
    rpc = JSON.parse(line);
  } catch {
    return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const canRetry = isRetryableRequest(rpc);
  const deadline = Date.now() + MAX_RETRY_MS;
  let backoffMs = 250;

  while (true) {
    try {
      const url = readEndpointUrl(discoveryPath);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: line,
        redirect: 'error',
      });
      if (res.status === 202) return null;
      const text = await res.text();
      if (!res.ok) {
        return JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32000, message: `HTTP ${res.status}: ${text.slice(0, 300)}` },
        });
      }
      return text;
    } catch (err) {
      if (!canRetry || Date.now() >= deadline) {
        return JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32001, message: err instanceof Error ? err.message : 'TideHand MCP server unreachable' },
        });
      }
      await new Promise((r) => setTimeout(r, Math.min(backoffMs, Math.max(50, deadline - Date.now()))));
      backoffMs = Math.min(2000, backoffMs * 2);
    }
  }
}

const { discoveryPath, tokenFile } = parseArgs(process.argv);
const token = readToken(tokenFile);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (rawLine) => {
  const line = rawLine.trim();
  if (!line) return;
  void forwardJsonRpc(line, { discoveryPath, token }).then((out) => {
    if (out) process.stdout.write(`${out}\n`);
  });
});
