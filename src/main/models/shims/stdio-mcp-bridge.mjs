// Standalone stdio MCP fallback bridge for CLI harnesses that do not support
// in-process Streamable HTTP MCP directly. Reads its per-run configuration from
// the sibling `tidehand-mcp-bridge-config.json` (mode 0600) so zero dynamic JS
// source interpolation is needed.

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const configUrl = new URL('./tidehand-mcp-bridge-config.json', import.meta.url);
const config = JSON.parse(readFileSync(configUrl, 'utf8'));

const ENDPOINT = config.endpoint;
const TOKEN = config.token;
const DESCRIBE_TOOL_NAME = config.describeToolName;
const RUN_TOOL_NAME = config.runToolName;
const LEGACY_DESCRIBE_TOOL_NAME =
  typeof config.legacyDescribeToolName === 'string' ? config.legacyDescribeToolName : 'tidehand_describe_tool';
const LEGACY_RUN_TOOL_NAME =
  typeof config.legacyRunToolName === 'string' ? config.legacyRunToolName : 'tidehand_run_tool';
const CANONICAL_DESCRIBE_TOOL_NAME =
  typeof config.canonicalDescribeToolName === 'string' ? config.canonicalDescribeToolName : undefined;
const CANONICAL_CALL_TOOL_NAME =
  typeof config.canonicalCallToolName === 'string' ? config.canonicalCallToolName : undefined;
const TOOLS = Array.isArray(config.eager) ? config.eager : [];
const DEFERRED = new Map((Array.isArray(config.deferred) ? config.deferred : []).map((item) => [item.name, item]));
const DEFERRED_BY_ORIGINAL = new Map(
  (Array.isArray(config.deferred) ? config.deferred : []).map((item) => [item.originalName, item]),
);

function parseArgumentsObject(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function resolveDeferred(name) {
  return DEFERRED.get(name) || DEFERRED_BY_ORIGINAL.get(name);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params = {} } = frame;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'tidehand-bridge', version: '0.1.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized') return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    let targetName = params.name;
    let targetArgs = params.arguments ?? {};
    if (CANONICAL_DESCRIBE_TOOL_NAME && targetName === CANONICAL_DESCRIBE_TOOL_NAME) {
      const requested = typeof targetArgs.name === 'string' ? targetArgs.name.trim() : '';
      const entry = resolveDeferred(requested);
      if (entry) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  name: entry.originalName,
                  exposedName: entry.name,
                  description: entry.description,
                  inputSchema: entry.inputSchema,
                }),
              },
            ],
          },
        });
        return;
      }
    }
    if (CANONICAL_CALL_TOOL_NAME && targetName === CANONICAL_CALL_TOOL_NAME) {
      const requested = typeof targetArgs.name === 'string' ? targetArgs.name.trim() : '';
      const entry = resolveDeferred(requested);
      if (entry) {
        targetName = entry.name;
        targetArgs = parseArgumentsObject(targetArgs.arguments);
      }
    }
    if (targetName === DESCRIBE_TOOL_NAME || targetName === LEGACY_DESCRIBE_TOOL_NAME) {
      const requested = typeof targetArgs.name === 'string' ? targetArgs.name.trim() : '';
      const entry = resolveDeferred(requested);
      if (!entry) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: 'DEFERRED_TOOL_NOT_FOUND', available: [...DEFERRED.keys()] }),
              },
            ],
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                name: entry.name,
                originalName: entry.originalName,
                description: entry.description,
                inputSchema: entry.inputSchema,
              }),
            },
          ],
        },
      });
      return;
    }
    if (targetName === RUN_TOOL_NAME || targetName === LEGACY_RUN_TOOL_NAME) {
      const requested = typeof targetArgs.name === 'string' ? targetArgs.name.trim() : '';
      const entry = resolveDeferred(requested);
      if (!entry) {
        send({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: `Deferred tool not found: ${requested}` }] },
        });
        return;
      }
      targetName = entry.name;
      targetArgs = parseArgumentsObject(targetArgs.arguments);
    }
    try {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({
          callId: String(id ?? Date.now()),
          name: targetName,
          input: targetArgs,
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const hasDetails =
          body && typeof body === 'object' && (body.message || body.field || body.reason || body.stepId);
        const errorText = hasDetails ? JSON.stringify(body) : String(body.error || 'Tool call denied by TideHand');
        send({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: errorText }] },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(body.result ?? null) }] },
      });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool bridge failed' }],
        },
      });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
});
