import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import { modelProtocol } from '../../shared/provider-presets';
import { HostError, type Data, type RunUsage } from '../../shared/host';
import { redactText } from '../diagnostics/redact';
import { normalizeGenericUsage } from '../usage/normalize';
import { assertEndpointStatus, endpoint, readLimited } from './network';
import { probeOllamaCapabilities, resolveOllamaRoot } from './ollama-capabilities';
import { completion, executablePath, processEnv, ProtocolClient, workspace, type ChildProcesses } from './process';
import { buildModelProxyEnv } from './proxy-env';
import { piProxy, resolvePiToolBindings, type PiProxyErrorDetail } from './pi-proxy';
import type { ResolveRuntime } from './runtimes/manager';
import { piRpcArguments } from './runtimes/probe';
import {
  isContextOverflowErrorMessage,
  record,
  RunError,
  str,
  type ListedModel,
  type Runtime,
  type RuntimeOutput,
} from './types';

export function bridgeSource(
  baseUrl: string,
  tools: { name: string; description?: string; inputSchema: Data }[],
): string {
  const definitions = resolvePiToolBindings(tools).map(({ exposedName, tool }) => {
    const rawDescription = tool.description || tool.name;
    const description =
      exposedName === tool.name || rawDescription.startsWith(`[${tool.name}]`)
        ? rawDescription
        : `[${tool.name}] ${rawDescription}`;
    return { ...tool, name: exposedName, description };
  });
  return [
    'import { request as httpRequest } from "node:http";',
    'const target = new URL(' + JSON.stringify(baseUrl + '/tool') + ');',
    'const tools = ' + JSON.stringify(definitions) + ';',
    'function postToolLoopback(payload, signal) {',
    '  return new Promise((resolve, reject) => {',
    '    if (signal?.aborted) { reject(new Error("Tool call aborted")); return; }',
    '    const body = Buffer.from(JSON.stringify(payload), "utf8");',
    '    let settled = false;',
    '    const finish = (err, value) => {',
    '      if (settled) return;',
    '      settled = true;',
    '      signal?.removeEventListener("abort", onAbort);',
    '      if (err) reject(err); else resolve(value);',
    '    };',
    '    const req = httpRequest({',
    '      hostname: target.hostname,',
    '      port: Number(target.port),',
    '      path: target.pathname + target.search,',
    '      method: "POST",',
    '      agent: false,',
    '      timeout: 0,',
    '      headers: { "Content-Type": "application/json", "Content-Length": String(body.length) },',
    '    }, (res) => {',
    '      const chunks = [];',
    '      res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));',
    '      res.on("end", () => {',
    '        const status = res.statusCode ?? 500;',
    '        const text = Buffer.concat(chunks).toString("utf8");',
    '        if (status < 200 || status >= 300) {',
    '          finish(new Error("Tool declined by TideHand"));',
    '          return;',
    '        }',
    '        try {',
    '          finish(null, JSON.parse(text));',
    '        } catch {',
    '          finish(new Error("Invalid tool response from TideHand"));',
    '        }',
    '      });',
    '      res.on("error", (err) => finish(err));',
    '    });',
    '    req.setTimeout(0);',
    '    const onAbort = () => {',
    '      req.destroy(new Error("Tool call aborted"));',
    '      finish(new Error("Tool call aborted"));',
    '    };',
    '    signal?.addEventListener("abort", onAbort, { once: true });',
    '    req.on("error", (err) => finish(err));',
    '    req.end(body);',
    '  });',
    '}',
    'export default function (pi) {',
    '  for (const tool of tools) {',
    '    pi.registerTool({ name: tool.name, label: tool.name, description: tool.description || tool.name,',
    '      parameters: tool.inputSchema,',
    '      async execute(id, input, signal) {',
    '        const { result } = await postToolLoopback({ id, input, name: tool.name }, signal);',
    '        return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], details: {} };',
    '      } });',
    '  }',
    '}',
  ].join('\n');
}

const GENERIC_GATEWAY_ERROR_RE = /TideHand model gateway rejected the request|Model endpoint rejected the request/iu;

export function mergePiErrorDetails(
  proxyDetail: PiProxyErrorDetail | undefined,
  assistantErrorMessage: string | undefined,
): Data | undefined {
  const proxyMessage = proxyDetail?.protocolMessage;
  let protocolMessage: string | undefined;
  if (proxyMessage && assistantErrorMessage) {
    const redundant =
      assistantErrorMessage === proxyMessage ||
      proxyMessage.includes(assistantErrorMessage) ||
      GENERIC_GATEWAY_ERROR_RE.test(assistantErrorMessage);
    protocolMessage = redundant
      ? proxyMessage
      : redactText(`${proxyMessage} | ${assistantErrorMessage}`, { maxLength: 512 });
  } else {
    protocolMessage = proxyMessage ?? assistantErrorMessage;
  }
  const out: Data = {
    ...(proxyDetail?.reason ? { reason: proxyDetail.reason } : {}),
    ...(proxyDetail?.protocolCode !== undefined ? { protocolCode: proxyDetail.protocolCode } : {}),
    ...(proxyDetail?.errorName ? { errorName: proxyDetail.errorName } : {}),
    ...(protocolMessage ? { protocolMessage } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createPi(
  processes: ChildProcesses,
  root: string,
  resolveExecutable: ResolveRuntime = executablePath,
): Runtime {
  return {
    tools: true,
    async catalog(connection, credentials) {
      if (!connection.baseUrl) throw new HostError('INVALID_MODEL_DESTINATION');
      const protocol = modelProtocol(connection.protocol);
      const path =
        connection.presetId === 'sub2api'
          ? 'models?client_version=0.147.0'
          : protocol === 'anthropic-messages' && !connection.baseUrl.endsWith('/v1')
            ? 'v1/models'
            : 'models';
      const response = await endpoint(connection.baseUrl, path, credentials, { protocol });
      assertEndpointStatus(response);
      const items = record(JSON.parse(await readLimited(response.body, 2 * 1024 * 1024))).data;
      if (!Array.isArray(items)) throw new HostError('MODEL_PROTOCOL_ERROR');
      const listed: ListedModel[] = items.flatMap((item) => {
        const modelId = str(record(item).id);
        return modelId
          ? [
              {
                modelId,
                name: str(record(item).display_name) ?? str(record(item).name) ?? modelId,
              } satisfies ListedModel,
            ]
          : [];
      });
      const ollamaRoot = resolveOllamaRoot(connection.baseUrl, connection.presetId);
      if (ollamaRoot && listed.length > 0) {
        const capsMap = await probeOllamaCapabilities(
          ollamaRoot,
          listed.map((item) => item.modelId),
        );
        for (const item of listed) {
          const caps = capsMap.get(item.modelId);
          if (!caps) continue;
          if (caps.thinking) item.efforts = ['medium', 'high'];
          if (caps.vision) item.images = true;
          if (caps.tools) item.tools = true;
          if (caps.contextWindow) item.contextWindow = caps.contextWindow;
        }
      }
      return listed;
    },
    async run(input) {
      const protocol = modelProtocol(input.protocol ?? input.connection.protocol);
      const isChatGptSiwc = input.connection.presetId === CHATGPT_SIWC_PRESET_ID && protocol === 'openai-responses';
      if (protocol !== 'openai-chat' && !isChatGptSiwc && input.tools.length) {
        throw new HostError('MODEL_TOOLS_UNVERIFIED');
      }
      return workspace(async (dir) => {
        const executable = await resolveExecutable(input.connection.executable, 'pi', input.signal);
        input.signal.throwIfAborted();
        let activeComplete: ReturnType<typeof completion<RuntimeOutput>> | undefined;
        const proxy = await piProxy(input, {
          onActivity: () => activeComplete?.touch(),
          holdIdle: () => (activeComplete ? activeComplete.hold() : () => {}),
        });
        let rpc: ProtocolClient | undefined;
        try {
          const config = join(dir, 'pi');
          const extension = join(dir, 'tidehand.ts');
          await mkdir(config, { mode: 0o700 });
          await writeFile(
            join(config, 'models.json'),
            JSON.stringify({
              providers: {
                tidehand: {
                  baseUrl: proxy.baseUrl,
                  api: protocol === 'openai-chat' ? 'openai-completions' : protocol,
                  apiKey: 'tidehand-local-gateway',
                  models: [
                    {
                      id: input.modelId,
                      name: input.modelId,
                      type: 'chat',
                      input: ['text'],
                      reasoning: !!input.effort,
                      contextWindow: input.contextWindow ?? 32768,
                      maxTokens: input.maxOutput ?? 4096,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    },
                  ],
                },
              },
            }),
            { mode: 0o600 },
          );
          const args = [...piRpcArguments];
          let handle: string | undefined;
          let workDir = join(dir, 'work');
          if (input.sessionMode === 'new_ephemeral') {
            args.push('--no-session');
          } else {
            handle = input.sessionMode === 'resume_owned' ? input.handle : randomUUID();
            if (!handle || !/^[0-9a-f-]{36}$/u.test(handle) || !/^[0-9a-f-]{36}$/u.test(input.connection.id)) {
              throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
            }
            const ownedDir = join(root, input.connection.id, String(input.connection.identityEpoch), handle);
            const historyDir = join(ownedDir, 'history');
            workDir = join(ownedDir, 'work');
            await mkdir(historyDir, { recursive: true, mode: 0o700 });
            await mkdir(workDir, { recursive: true, mode: 0o700 });
            args.push('--session-dir', historyDir, '--session-id', handle);
          }
          if (input.tools.length) {
            await writeFile(extension, bridgeSource(proxy.baseUrl, input.tools), { mode: 0o600 });
            args.push('--extension', extension);
          }

          const proxyEnv = await buildModelProxyEnv({
            targetUrl: input.connection.baseUrl ?? 'https://api.openai.com/v1',
          });
          const client = new ProtocolClient(
            processes.start(
              executable,
              args,
              workDir,
              processEnv(dir, executable, {
                ...proxyEnv,
                ...(input.credentials.envVars ?? {}),
                PI_CODING_AGENT_DIR: config,
              }),
            ),
            'pi',
          );
          rpc = client;
          const selection = await client.call('set_model', { provider: 'tidehand', modelId: input.modelId });
          if (selection.id !== input.modelId || selection.provider !== 'tidehand')
            throw new HostError('MODEL_NOT_FOUND');
          await client.call('set_auto_retry', { enabled: false });
          await client.call('set_auto_compaction', { enabled: false });
          if (input.effort) await client.call('set_thinking_level', { level: input.effort });

          const complete = completion<RuntimeOutput>(input.signal, () => {
            void client.call('abort').catch(() => {});
          });
          activeComplete = complete;
          client.disconnect = complete.reject;
          let text = '';
          let failed = false;
          let assistantErrorMessage: string | undefined;
          let fallbackUsage: RunUsage | undefined;
          client.notify = (event) => {
            complete.touch();
            const update = record(event.assistantMessageEvent);
            if (event.type === 'message_update' && update.type === 'text_delta' && typeof update.delta === 'string') {
              text += update.delta;
              input.delta(update.delta);
            }
            if (
              event.type === 'message_update' &&
              update.type === 'thinking_delta' &&
              typeof update.delta === 'string'
            ) {
              input.reasoningDelta?.(update.delta);
            }
            if (event.type === 'message_end') {
              const message = record(event.message);
              if (message.role === 'assistant' && message.stopReason === 'error') {
                failed = true;
                const rawErr = str(message.errorMessage);
                if (rawErr) {
                  assistantErrorMessage = redactText(rawErr, { maxLength: 512 });
                }
              }
              if (message.usage) {
                const parsed = normalizeGenericUsage(message.usage);
                if (parsed) fallbackUsage = parsed;
              }
            }
            if (event.type === 'agent_settled') {
              const errorDetails = mergePiErrorDetails(proxy.errorDetail(), assistantErrorMessage);
              if (proxy.error() === 'EXECUTION_UNKNOWN') {
                complete.reject(new HostError('EXECUTION_UNKNOWN', errorDetails));
              } else if (input.signal.aborted) {
                complete.reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
              } else if (proxy.rejectedBeforeExecution()) {
                complete.reject(
                  new RunError(proxy.error() ?? 'MODEL_PROVIDER_FAILED', 'unexecuted', true, errorDetails),
                );
              } else if (proxy.error() || failed) {
                const code =
                  proxy.error() ??
                  (assistantErrorMessage && isContextOverflowErrorMessage(assistantErrorMessage)
                    ? 'MODEL_CONTEXT_OVERFLOW'
                    : assistantErrorMessage &&
                        /\b(timed?\s*out|timeout|headers\s*timeout)\b/iu.test(assistantErrorMessage)
                      ? 'MODEL_PROTOCOL_TIMEOUT'
                      : 'MODEL_PROVIDER_FAILED');
                complete.reject(new RunError(code, 'failed', false, errorDetails));
              } else if (!proxy.started()) {
                complete.reject(new RunError('MODEL_PROMPT_NOT_STARTED', 'unexecuted', true));
              } else {
                const usage = proxy.usage() ?? fallbackUsage;
                complete.resolve({ text, handle, ...(usage ? { usage } : {}) });
              }
            }
          };
          try {
            if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            input.onSteerReady?.(async (steered) => {
              if (input.signal.aborted) return false;
              try {
                await client.call('steer', { message: steered.content });
                return true;
              } catch {
                return false;
              }
            });
            await client.call('prompt', { message: JSON.stringify(input.messages) }).then((result) => {
              if (result.disposition === 'handled' && !proxy.started()) {
                complete.reject(new RunError('MODEL_PROMPT_NOT_STARTED', 'unexecuted', true));
              }
            });
            return await complete.promise;
          } finally {
            input.onSteerReady?.(undefined);
            complete.clear();
          }
        } finally {
          rpc?.close();
          proxy.close();
        }
      });
    },
  };
}
