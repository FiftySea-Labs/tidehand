// Standalone stdio MCP fallback bridge for CLI harnesses that do not support
// in-process Streamable HTTP MCP directly. Reads its per-run configuration from
// the sibling `tidehand-mcp-bridge-config.json` (mode 0600) so zero dynamic JS
// source interpolation is needed.

import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';

const configUrl = new URL('./tidehand-mcp-bridge-config.json', import.meta.url);
const config = JSON.parse(readFileSync(configUrl, 'utf8'));

const ENDPOINT = new URL(config.endpoint);
const TOKEN = config.token;
const DESCRIBE_TOOL_NAME = config.describeToolName;
const RUN_TOOL_NAME = config.runToolName;
const LEGACY_DESCRIBE_TOOL_NAME =
  typeof config.legacyDescribeToolName === 'string' ? config.legacyDescribeToolName : 'tidehand_describe_tool';
const LEGACY_RUN_TOOL_NAME =
  typeof config.legacyRunToolName === 'string' ? config.legacyRunToolName : 'tidehand_run_tool';
const CANONICAL_SEARCH_TOOL_NAME =
  typeof config.canonicalSearchToolName === 'string' ? config.canonicalSearchToolName : undefined;
const CANONICAL_DESCRIBE_TOOL_NAME =
  typeof config.canonicalDescribeToolName === 'string' ? config.canonicalDescribeToolName : undefined;
const CANONICAL_CALL_TOOL_NAME =
  typeof config.canonicalCallToolName === 'string' ? config.canonicalCallToolName : undefined;
const TOOLS = Array.isArray(config.eager) ? config.eager : [];
const DEFERRED_LIST = Array.isArray(config.deferred) ? config.deferred : [];
const DEFERRED = new Map(DEFERRED_LIST.map((item) => [item.name, item]));
const DEFERRED_BY_ORIGINAL = new Map(DEFERRED_LIST.map((item) => [item.originalName, item]));

const inFlightRequests = new Map();
const activeHttpReqs = new Set();
let stdinClosed = false;

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseArgumentsObject(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return isPlainRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isPlainRecord(value) ? value : {};
}

function normalizeBridgeToolCallArgs(rawArgs) {
  if (!isPlainRecord(rawArgs)) return {};
  if (rawArgs.arguments !== undefined && rawArgs.arguments !== null) return rawArgs;
  const hadNullArguments = rawArgs.arguments === null;
  const { name, input, arguments: _nullArgs, ...rest } = rawArgs;
  if (typeof name !== 'string' || !name.trim()) return rawArgs;
  const restKeys = Object.keys(rest);
  if (restKeys.length === 0) {
    if (isPlainRecord(input)) {
      return { name, arguments: input };
    }
    return hadNullArguments ? { name, arguments: {} } : rawArgs;
  }
  if (input === undefined) {
    return { name, arguments: rest };
  }
  return { name, arguments: { input, ...rest } };
}

function extractDescribeNames(rawArgs, maxNames = 8) {
  if (!isPlainRecord(rawArgs)) return [];
  const out = [];
  const seen = new Set();
  const push = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed) || out.length >= maxNames) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(rawArgs.names)) {
    for (const entry of rawArgs.names) push(entry);
  }
  push(rawArgs.name);
  return out;
}

function splitWords(value) {
  return String(value ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

function rankDeferredTools(rawArgs) {
  if (!isPlainRecord(rawArgs) || DEFERRED_LIST.length === 0) return [];
  const queries = [];
  if (Array.isArray(rawArgs.queries)) {
    for (const q of rawArgs.queries) {
      if (typeof q === 'string' && q.trim()) queries.push(q.trim().toLowerCase());
    }
  }
  if (typeof rawArgs.query === 'string' && rawArgs.query.trim()) {
    queries.push(rawArgs.query.trim().toLowerCase());
  }
  if (queries.length === 0) return [];
  const terms = new Set(queries.flatMap(splitWords));
  return DEFERRED_LIST.map((item, index) => {
    const nameWords = new Set(splitWords(`${item.originalName} ${item.name}`));
    const descWords = new Set(splitWords(item.description));
    const origLower = String(item.originalName ?? '').toLowerCase();
    const exposedLower = String(item.name ?? '').toLowerCase();
    const exact = queries.some((q) => q === origLower || q === exposedLower);
    let score = 0;
    for (const term of terms) {
      if (nameWords.has(term)) score += 3;
      else if (descWords.has(term)) score += 1;
    }
    return { item, exact, score, index };
  })
    .filter((entry) => entry.exact || entry.score > 0)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || a.index - b.index);
}

function send(frame) {
  if (stdinClosed) return;
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function resolveDeferred(name) {
  return DEFERRED.get(name) || DEFERRED_BY_ORIGINAL.get(name);
}

/**
 * Posts a tool invocation to the local TideHand loopback server via `node:http`
 * with `timeout: 0` (avoiding Node Undici's 300s default fetch headers/body
 * timeout so 24h approval waits and long sub-delegations never disconnect).
 */
function postLoopbackTool(requestKey, payload) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      activeHttpReqs.delete(req);
      if (requestKey !== undefined) inFlightRequests.delete(requestKey);
      if (err) reject(err);
      else resolve(value);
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
          authorization: `Bearer ${TOKEN}`,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const status = res.statusCode ?? 500;
          const rawText = Buffer.concat(chunks).toString('utf8');
          let parsed = {};
          try {
            parsed = rawText ? JSON.parse(rawText) : {};
          } catch {
            parsed = {};
          }
          finish(null, { ok: status >= 200 && status < 300, status, body: parsed });
        });
        res.on('error', (err) => finish(err));
      },
    );
    req.setTimeout(0);
    activeHttpReqs.add(req);
    if (requestKey !== undefined) {
      inFlightRequests.set(requestKey, req);
    }
    req.on('error', (err) => finish(err));
    req.end(body);
  });
}

function formatErrorText(body) {
  const hasDetails =
    body && typeof body === 'object' && (body.message || body.field || body.reason || body.stepId || body.hint);
  return hasDetails ? JSON.stringify(body) : String(body?.error || 'Tool call denied by TideHand');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => {
  stdinClosed = true;
  for (const req of activeHttpReqs) {
    req.destroy(new Error('Parent stdin closed'));
  }
  activeHttpReqs.clear();
  inFlightRequests.clear();
});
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
  if (method === 'notifications/cancelled') {
    const cancelId = params?.requestId;
    if (cancelId !== undefined && cancelId !== null) {
      const key = String(cancelId);
      const activeReq = inFlightRequests.get(key);
      if (activeReq) {
        inFlightRequests.delete(key);
        // Destroys the loopback HTTP request so the bridge aborts the tool call;
        // the catch block emits a prompt `{ isError: true }` cancellation reply
        // as required by TideHand's stdio bridge cancellation contract.
        activeReq.destroy(new Error('Request cancelled'));
      }
    }
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const requestKey = id !== undefined && id !== null ? String(id) : undefined;
    let targetName = params.name;
    let targetArgs = isPlainRecord(params.arguments) ? params.arguments : {};

    if (CANONICAL_SEARCH_TOOL_NAME && targetName === CANONICAL_SEARCH_TOOL_NAME && DEFERRED_LIST.length > 0) {
      try {
        const limitRaw =
          typeof targetArgs.limit === 'number' && Number.isFinite(targetArgs.limit) ? targetArgs.limit : 5;
        const limit = Math.max(1, Math.min(20, Math.floor(limitRaw)));
        const bridgeRanked = rankDeferredTools(targetArgs);
        const hostRes = await postLoopbackTool(requestKey, {
          callId: String(id ?? Date.now()),
          name: CANONICAL_SEARCH_TOOL_NAME,
          input: targetArgs,
        });
        if (!hostRes.ok) {
          send({
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: formatErrorText(hostRes.body) }] },
          });
          return;
        }
        const hostData = isPlainRecord(hostRes.body?.result) ? hostRes.body.result : {};
        const hostTools = Array.isArray(hostData.tools) ? hostData.tools : [];
        const mergedTools = [];
        const seenNames = new Set();
        let bridgeIdx = 0;
        let hostIdx = 0;
        while (mergedTools.length < limit && (bridgeIdx < bridgeRanked.length || hostIdx < hostTools.length)) {
          const nextBridge = bridgeRanked[bridgeIdx];
          if (nextBridge && (nextBridge.exact || hostIdx >= hostTools.length || bridgeIdx <= hostIdx)) {
            bridgeIdx++;
            if (!seenNames.has(nextBridge.item.originalName)) {
              seenNames.add(nextBridge.item.originalName);
              mergedTools.push({
                name: nextBridge.item.originalName,
                exposedName: nextBridge.item.name,
                description: nextBridge.item.description,
                inputSchema: nextBridge.item.inputSchema,
              });
            }
          } else if (hostIdx < hostTools.length) {
            const hostItem = hostTools[hostIdx++];
            const hostName = typeof hostItem?.name === 'string' ? hostItem.name : '';
            if (hostName && !seenNames.has(hostName)) {
              seenNames.add(hostName);
              mergedTools.push(hostItem);
            }
          }
        }
        const hostTotal = typeof hostData.totalDeferred === 'number' ? hostData.totalDeferred : 0;
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  tools: mergedTools,
                  totalDeferred: hostTotal + DEFERRED_LIST.length,
                  hint:
                    mergedTools.length > 0
                      ? 'Run a tool with tool_call({ name, arguments }). Call tool_describe for tools without inputSchema.'
                      : 'No matching deferred tool.',
                }),
              },
            ],
          },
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

    if (!CANONICAL_SEARCH_TOOL_NAME && targetName === 'tool_search' && DEFERRED_LIST.length > 0) {
      const limitRaw = typeof targetArgs.limit === 'number' && Number.isFinite(targetArgs.limit) ? targetArgs.limit : 5;
      const limit = Math.max(1, Math.min(20, Math.floor(limitRaw)));
      const matched = rankDeferredTools(targetArgs)
        .slice(0, limit)
        .map((entry) => ({
          name: entry.item.originalName,
          exposedName: entry.item.name,
          description: entry.item.description,
          inputSchema: entry.item.inputSchema,
        }));
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                tools: matched,
                totalDeferred: DEFERRED_LIST.length,
                hint:
                  matched.length > 0
                    ? 'Run a tool with tool_call({ name, arguments }). Call tool_describe for tools without inputSchema.'
                    : 'No matching deferred tool.',
              }),
            },
          ],
        },
      });
      return;
    }

    if (CANONICAL_DESCRIBE_TOOL_NAME && targetName === CANONICAL_DESCRIBE_TOOL_NAME) {
      const requestedList = extractDescribeNames(targetArgs);
      if (requestedList.length > 0) {
        const bridgeHitByRequest = new Map();
        const remainingNames = [];
        for (const reqName of requestedList) {
          const entry = resolveDeferred(reqName);
          if (entry) bridgeHitByRequest.set(reqName, entry);
          else remainingNames.push(reqName);
        }
        if (bridgeHitByRequest.size > 0) {
          try {
            const hostToolsByName = new Map();
            const hostNotFound = new Set();
            if (remainingNames.length > 0) {
              const hostRes = await postLoopbackTool(requestKey, {
                callId: String(id ?? Date.now()),
                name: CANONICAL_DESCRIBE_TOOL_NAME,
                input: { names: remainingNames },
              });
              if (hostRes.ok && isPlainRecord(hostRes.body?.result)) {
                const resObj = hostRes.body.result;
                if (Array.isArray(resObj.tools)) {
                  for (const item of resObj.tools) {
                    if (isPlainRecord(item) && typeof item.name === 'string') {
                      hostToolsByName.set(item.name, item);
                    }
                  }
                }
                if (Array.isArray(resObj.notFound)) {
                  for (const nf of resObj.notFound) {
                    if (typeof nf === 'string') hostNotFound.add(nf);
                  }
                }
              } else {
                for (const nf of remainingNames) hostNotFound.add(nf);
              }
            }
            if (requestedList.length === 1 && remainingNames.length === 0) {
              const single = bridgeHitByRequest.get(requestedList[0]);
              const wantsPlural = Array.isArray(targetArgs.names);
              const payload = wantsPlural
                ? {
                    tools: [
                      {
                        name: single.originalName,
                        exposedName: single.name,
                        description: single.description,
                        inputSchema: single.inputSchema,
                      },
                    ],
                  }
                : {
                    name: single.originalName,
                    exposedName: single.name,
                    description: single.description,
                    inputSchema: single.inputSchema,
                  };
              send({
                jsonrpc: '2.0',
                id,
                result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
              });
              return;
            }
            const mergedTools = [];
            const notFound = [];
            const seen = new Set();
            for (const reqName of requestedList) {
              const bridgeEntry = bridgeHitByRequest.get(reqName);
              if (bridgeEntry) {
                if (!seen.has(bridgeEntry.originalName)) {
                  seen.add(bridgeEntry.originalName);
                  mergedTools.push({
                    name: bridgeEntry.originalName,
                    exposedName: bridgeEntry.name,
                    description: bridgeEntry.description,
                    inputSchema: bridgeEntry.inputSchema,
                  });
                }
                continue;
              }
              const hostEntry = hostToolsByName.get(reqName);
              if (hostEntry) {
                const hostKey = String(hostEntry.name ?? reqName);
                if (!seen.has(hostKey)) {
                  seen.add(hostKey);
                  mergedTools.push(hostEntry);
                }
              } else if (hostNotFound.has(reqName) || !hostToolsByName.size) {
                notFound.push(reqName);
              }
            }
            for (const [hostName, hostEntry] of hostToolsByName.entries()) {
              if (!seen.has(hostName)) {
                seen.add(hostName);
                mergedTools.push(hostEntry);
              }
            }
            send({
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      tools: mergedTools,
                      ...(notFound.length > 0 ? { notFound } : {}),
                    }),
                  },
                ],
              },
            });
            return;
          } catch (error) {
            send({
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool bridge failed' }],
              },
            });
            return;
          }
        }
      }
    }

    if (CANONICAL_CALL_TOOL_NAME && targetName === CANONICAL_CALL_TOOL_NAME) {
      const normalized = normalizeBridgeToolCallArgs(targetArgs);
      const requested = typeof normalized.name === 'string' ? normalized.name.trim() : '';
      const entry = resolveDeferred(requested);
      if (entry) {
        targetName = entry.name;
        targetArgs = parseArgumentsObject(normalized.arguments);
      } else {
        targetArgs = normalized;
      }
    }

    if (targetName === DESCRIBE_TOOL_NAME || targetName === LEGACY_DESCRIBE_TOOL_NAME) {
      const requestedList = extractDescribeNames(targetArgs);
      const wantsPlural = Array.isArray(targetArgs.names) || requestedList.length > 1;
      if (!wantsPlural) {
        const requested = requestedList[0] ?? '';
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
      const toolsOut = [];
      const notFound = [];
      const seen = new Set();
      for (const reqName of requestedList) {
        const entry = resolveDeferred(reqName);
        if (!entry) {
          notFound.push(reqName);
          continue;
        }
        if (!seen.has(entry.name)) {
          seen.add(entry.name);
          toolsOut.push({
            name: entry.name,
            originalName: entry.originalName,
            description: entry.description,
            inputSchema: entry.inputSchema,
          });
        }
      }
      if (toolsOut.length === 0) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: 'DEFERRED_TOOL_NOT_FOUND',
                  notFound,
                  available: [...DEFERRED.keys()],
                }),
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
              text: JSON.stringify({ tools: toolsOut, ...(notFound.length > 0 ? { notFound } : {}) }),
            },
          ],
        },
      });
      return;
    }

    if (targetName === RUN_TOOL_NAME || targetName === LEGACY_RUN_TOOL_NAME) {
      const normalized = normalizeBridgeToolCallArgs(targetArgs);
      const requested = typeof normalized.name === 'string' ? normalized.name.trim() : '';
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
      targetArgs = parseArgumentsObject(normalized.arguments);
    }

    try {
      const response = await postLoopbackTool(requestKey, {
        callId: String(id ?? Date.now()),
        name: targetName,
        input: targetArgs,
      });
      if (!response.ok) {
        send({
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: formatErrorText(response.body) }] },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(response.body?.result ?? null) }] },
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
