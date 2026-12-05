import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { normalizeAnthropicUsage } from '../usage/normalize';
import { createControlledToolBridge, wrapPromptEnvelope } from './acp-bridge';
import { claudeProfiles } from './claude-profile';
import { evaluateNativeToolDecision, trustedSshAgentEnv } from './execution-profile';
import { completion, executablePath, processEnv, ProtocolClient, workspace, type ChildProcesses } from './process';
import { buildModelProxyEnv } from './proxy-env';
import {
  isRefusedSessionMessage,
  record,
  RunError,
  str,
  type Connection,
  type ListedModel,
  type Runtime,
  type RuntimeOutput,
} from './types';

const CLAUDE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const CLAUDE_SHELL_TOOLS = new Set(['Bash']);
const CLAUDE_ALWAYS_DISALLOWED = [
  'EnterPlanMode',
  'ExitPlanMode',
  'AskUserQuestion',
  'NotebookEdit',
  'Task',
  'Agent',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'RemoteTrigger',
  'ListAgents',
  'Workflow',
  'WebFetch',
];

const DEFAULT_CLAUDE_MODELS: ListedModel[] = [
  {
    modelId: 'claude-opus-5',
    name: 'Claude Opus 5',
    modelKey: 'anthropic/claude-opus-5',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
  {
    modelId: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    modelKey: 'anthropic/claude-sonnet-5',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
  {
    modelId: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    modelKey: 'anthropic/claude-haiku-4-5',
    contextWindow: 200_000,
    efforts: ['low', 'medium'],
    tools: true,
  },
];

// Isolated worker script hosting Claude Agent SDK with strict permission isolation:
// native built-in tools are disabled (`tools: []`), project/user settings are ignored
// (`settingSources: []`), and only TideHand's per-run controlled MCP bridge is permitted.
const worker = `
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
let query;
let running = false;
let pushSteer;
let closePrompt;
const pendingCanUse = new Map();
let canUseCounter = 0;
const sdk = await import(pathToFileURL(process.argv[2]).href);
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', async line => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const reply = (success, data) => emit({ type: 'response', id: frame.id, success, data });
  if (frame.type === 'can_use_tool_result') {
    const waiter = pendingCanUse.get(frame.requestId);
    if (waiter) {
      pendingCanUse.delete(frame.requestId);
      waiter({
        behavior: frame.behavior === 'allow' ? 'allow' : frame.behavior === 'ask' ? 'ask' : 'deny',
        ...(frame.message ? { message: String(frame.message) } : {}),
      });
    }
    return;
  }
  if (frame.type === 'ready') return reply(typeof sdk.query === 'function', {});
  if (frame.type === 'stop') {
    closePrompt?.();
    for (const waiter of pendingCanUse.values()) waiter({ behavior: 'deny', message: 'Run stopped' });
    pendingCanUse.clear();
    try { if (query) await query.interrupt(); reply(true, {}); } catch { reply(false, {}); }
    return;
  }
  if (frame.type === 'steer') {
    if (!running || !pushSteer || typeof frame.prompt !== 'string') return reply(false, {});
    pushSteer(frame.prompt);
    return reply(true, {});
  }
  if (frame.type !== 'start' || running) return reply(false, {});
  running = true;
  reply(true, {});
  try {
    const allowWebSearch = frame.allowWebSearch === true;
    const nativeToolsEnabled = frame.nativeToolsEnabled === true;
    const allowedTools = new Set(Array.isArray(frame.allowedTools) ? frame.allowedTools : []);
    if (allowWebSearch) allowedTools.add('WebSearch');
    const disallowedTools = Array.isArray(frame.disallowedTools) ? frame.disallowedTools : [];
    const mcpServers = frame.mcpScript
      ? { tidehand: { command: process.execPath, args: [frame.mcpScript] } }
      : {};
    const pendingPrompts = [frame.prompt];
    let waitingResolve;
    let promptClosed = false;
    pushSteer = (text) => {
      if (promptClosed) return;
      if (waitingResolve) {
        const resolve = waitingResolve;
        waitingResolve = undefined;
        resolve(text);
      } else {
        pendingPrompts.push(text);
      }
    };
    closePrompt = () => {
      promptClosed = true;
      if (waitingResolve) {
        const resolve = waitingResolve;
        waitingResolve = undefined;
        resolve(null);
      }
    };
    async function* prompt() {
      while (true) {
        if (pendingPrompts.length > 0) {
          const next = pendingPrompts.shift();
          yield { type: 'user', message: { role: 'user', content: next }, parent_tool_use_id: null };
          continue;
        }
        if (promptClosed) break;
        const next = await new Promise(resolve => { waitingResolve = resolve; });
        if (next === null) break;
        yield { type: 'user', message: { role: 'user', content: next }, parent_tool_use_id: null };
      }
    }
    const requestHostCheck = (eventType, toolName, toolInput) => {
      const requestId = 'cu_' + (++canUseCounter);
      return new Promise((resolve) => {
        pendingCanUse.set(requestId, resolve);
        emit({
          type: eventType,
          requestId,
          toolName,
          input: toolInput && typeof toolInput === 'object' ? toolInput : {},
        });
      });
    };
    const hooks = nativeToolsEnabled
      ? {
          PreToolUse: [
            {
              hooks: [
                async (hookInput) => {
                  const toolName = typeof hookInput?.tool_name === 'string' ? hookInput.tool_name : '';
                  const toolInput =
                    hookInput?.tool_input && typeof hookInput.tool_input === 'object' ? hookInput.tool_input : {};
                  if (!toolName || allowedTools.has(toolName)) {
                    return { continue: true };
                  }
                  const res = await requestHostCheck('pre_tool_use', toolName, toolInput);
                  if (res.behavior === 'deny') {
                    return {
                      continue: false,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'deny',
                        permissionDecisionReason: res.message || 'Blocked by TideHand policy',
                      },
                    };
                  }
                  if (res.behavior === 'allow') {
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'allow',
                      },
                    };
                  }
                  if (res.behavior === 'ask') {
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'ask',
                      },
                    };
                  }
                  return { continue: true };
                },
              ],
            },
          ],
        }
      : undefined;
    query = sdk.query({
      prompt: prompt(),
      options: {
        cwd: typeof frame.cwd === 'string' && frame.cwd ? frame.cwd : process.cwd(),
        model: frame.model,
        env: process.env,
        includePartialMessages: true,
        persistSession: frame.persist === true,
        resume: frame.resume || undefined,
        effort: frame.effort || undefined,
        ...(typeof frame.systemPrompt === 'string' && frame.systemPrompt.length > 0
          ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: frame.systemPrompt } }
          : {}),
        settingSources: [],
        strictMcpConfig: true,
        tools: nativeToolsEnabled
          ? { type: 'preset', preset: 'claude_code' }
          : allowWebSearch
            ? ['WebSearch']
            : [],
        ...(nativeToolsEnabled && disallowedTools.length > 0 ? { disallowedTools } : {}),
        ...(hooks ? { hooks } : {}),
        mcpServers,
        permissionMode: nativeToolsEnabled ? 'default' : 'dontAsk',
        canUseTool: async (toolName, toolInput) => {
          const normalizedInput = toolInput && typeof toolInput === 'object' ? toolInput : {};
          if (typeof toolName === 'string' && allowedTools.has(toolName)) {
            return { behavior: 'allow', updatedInput: normalizedInput };
          }
          if (nativeToolsEnabled && typeof toolName === 'string') {
            const decision = await requestHostCheck('can_use_tool', toolName, normalizedInput);
            if (decision.behavior === 'allow') {
              return { behavior: 'allow', updatedInput: normalizedInput };
            }
            return { behavior: 'deny', message: decision.message || 'Denied by TideHand policy' };
          }
          return { behavior: 'deny', message: 'Tool unavailable outside TideHand controlled bridge' };
        },
      },
    });
    for await (const message of query) {
      if (message.type === 'system' && message.subtype === 'init') {
        emit({ type: 'session', id: message.session_id });
      } else if (message.type === 'stream_event' && message.event?.delta?.type === 'text_delta') {
        emit({ type: 'delta', text: message.event.delta.text });
      } else if (message.type === 'stream_event' && message.event?.delta?.type === 'thinking_delta') {
        emit({ type: 'reasoning', text: message.event.delta.thinking });
      } else if (message.type === 'result') {
        closePrompt?.();
        emit({
          type: 'completed',
          success: message.subtype === 'success' && !message.is_error,
          text: message.result,
          error: Array.isArray(message.errors) ? message.errors.filter(Boolean).join('; ') : undefined,
          usage: message.usage,
          totalCostUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : undefined,
        });
      }
    }
    closePrompt?.();
    emit({ type: 'ended' });
  } catch (error) {
    emit({ type: 'failed', error: error instanceof Error ? error.message : 'SDK failed' });
  }
});
`;

function sdkPath(override: string | undefined): string {
  if (override && (override.endsWith('.mjs') || override.endsWith('.js') || override.endsWith('.cjs'))) {
    return override;
  }
  try {
    const requirePackage = createRequire(join(process.cwd(), 'package.json'));
    return requirePackage.resolve('@anthropic-ai/claude-agent-sdk');
  } catch {
    throw new HostError('MODEL_CLAUDE_SDK_MISSING');
  }
}

export function createClaude(processes: ChildProcesses, root?: string, localHome?: string): Runtime {
  const profiles = claudeProfiles(root ?? join(process.cwd(), '.tidehand-claude-profiles'), localHome);
  const activeLogins = new Map<string, AbortController>();

  async function inspectAccount(connection: Connection, credentials?: { envVars?: Record<string, string> }) {
    if (connection.authMode === 'api-key' || (!connection.authMode && connection.secretId)) {
      return {
        fingerprint: connection.accountFingerprint ?? `anthropic-key:${connection.id}`,
        models: DEFAULT_CLAUDE_MODELS,
      };
    }
    const binary = await profiles.detectExecutable(connection.executable);
    if (!binary) throw new HostError('MODEL_RUNTIME_MISSING');
    const configDir = await profiles.prepare(connection);
    const status = await profiles.readCliStatus(binary, configDir, undefined, credentials?.envVars);
    if (!status.loggedIn) {
      throw new HostError(status.notSubscription ? 'MODEL_AUTH_REQUIRED' : 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE');
    }
    const fingerprint = profiles.fingerprintFromStatus(status, configDir);
    if (connection.accountFingerprint && connection.accountFingerprint !== fingerprint) {
      throw new HostError('MODEL_ACCOUNT_CHANGED');
    }
    const label =
      [status.email, status.planDisplayName ?? status.subscriptionType].filter(Boolean).join(' · ') || 'Claude Code';
    return { fingerprint, label, models: DEFAULT_CLAUDE_MODELS };
  }

  return {
    tools: true,
    inspectAccount,
    forgetProfile: profiles.forget,
    async hasLocalAccount() {
      return (await profiles.inspectLocal()).available;
    },
    inspectLocal: () => profiles.inspectLocal(),
    cancelLogin(connection) {
      activeLogins.get(connection.id)?.abort();
      activeLogins.delete(connection.id);
    },
    async login(connection) {
      if (connection.authMode === 'local') throw new HostError('MODEL_LOCAL_ACCOUNT_REAUTHORIZE');
      const binary = await profiles.detectExecutable(connection.executable);
      if (!binary) throw new HostError('MODEL_RUNTIME_MISSING');
      activeLogins.get(connection.id)?.abort();
      const controller = new AbortController();
      activeLogins.set(connection.id, controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]);
      void profiles.startCliLogin(processes, connection, binary, signal).finally(() => {
        if (activeLogins.get(connection.id) === controller) activeLogins.delete(connection.id);
      });
      return { started: true, authUrl: 'https://claude.ai/login' } satisfies Data;
    },
    async catalog(connection, credentials) {
      if (connection.authMode === 'local' || connection.authMode === 'subscription') {
        return (await inspectAccount(connection, credentials)).models;
      }
      return DEFAULT_CLAUDE_MODELS;
    },
    async run(input) {
      const subscription = input.connection.authMode === 'local' || input.connection.authMode === 'subscription';
      if (!subscription && (!input.credentials.apiKey || input.credentials.headers)) {
        throw new HostError('MODEL_AUTH_REQUIRED');
      }
      return workspace(async (dir) => {
        const node = await executablePath(undefined, 'node');
        const script = join(dir, 'adapter.mjs');
        await writeFile(script, worker, { mode: 0o600 });
        let activeComplete: ReturnType<typeof completion<RuntimeOutput>> | undefined;
        const bridgedInput: typeof input = {
          ...input,
          async callTool(callId, name, args) {
            const releaseIdle = activeComplete?.hold();
            try {
              return await input.callTool(callId, name, args);
            } finally {
              releaseIdle?.();
            }
          },
        };
        const bridge = input.tools.length ? await createControlledToolBridge(dir, bridgedInput) : undefined;
        const terminalMcpTools = bridge
          ? ['schedule_report_no_update', 'flow_report_no_update', 'proactive_stay_silent']
              .map((toolName) => bridge.exposedNameFor(toolName))
              .filter((exposedName): exposedName is string => Boolean(exposedName))
              .map((exposedName) => `mcp__tidehand__${exposedName}`)
          : [];
        let extraEnv: NodeJS.ProcessEnv = {
          // Disable native auto-memory and repetitive turn/task reminders so TideHand stays the single source of truth.
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_AUTO_DREAM: '1',
          CLAUDE_CODE_TODO_REMINDER_MODE: 'off',
          CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
          ...(terminalMcpTools.length > 0 ? { CLAUDE_CODE_TERMINAL_MCP_TOOLS: terminalMcpTools.join(',') } : {}),
          ...trustedSshAgentEnv(input.executionProfile),
        };
        if (subscription) {
          const isGuestStrict =
            input.executionProfile?.mode === 'host_controlled_strict' && input.executionProfile.nonOwner === true;
          if (isGuestStrict) {
            const guestConfigDir = join(dir, 'guest-claude-config');
            await mkdir(guestConfigDir, { recursive: true, mode: 0o700 });
            extraEnv = { ...extraEnv, CLAUDE_CONFIG_DIR: guestConfigDir };
          } else {
            const configDir = await profiles.prepare(input.connection);
            extraEnv = { ...extraEnv, CLAUDE_CONFIG_DIR: configDir };
          }
        } else {
          extraEnv = { ...extraEnv, ANTHROPIC_API_KEY: input.credentials.apiKey };
        }
        const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://api.anthropic.com' });
        const client = new ProtocolClient(
          processes.start(
            node,
            [script, sdkPath(input.connection.executable)],
            join(dir, 'work'),
            processEnv(dir, node, { ...proxyEnv, ...(input.credentials.envVars ?? {}), ...extraEnv }),
          ),
          'pi',
        );
        try {
          await client.call('ready');
          let text = '';
          let handle: string | undefined;
          let stopRequested = false;
          const complete = completion<RuntimeOutput>(input.signal, () => {
            stopRequested = true;
            void client.call('stop').catch(() => {});
          });
          activeComplete = complete;
          client.disconnect = complete.reject;
          client.notify = (event) => {
            complete.touch();
            if (
              (event.type === 'can_use_tool' || event.type === 'pre_tool_use') &&
              typeof event.requestId === 'string' &&
              typeof event.toolName === 'string'
            ) {
              const isPreHook = event.type === 'pre_tool_use';
              const requestId = event.requestId;
              const toolName = event.toolName;
              const toolInput = record(event.input);
              const profile = input.executionProfile;
              void (async () => {
                if (!profile || profile.mode === 'host_controlled_strict' || !profile.allowNativeFileTools) {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: 'Native tools disabled in host_controlled_strict mode.',
                  });
                  return;
                }
                if (CLAUDE_ALWAYS_DISALLOWED.includes(toolName)) {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: `Tool ${toolName} is managed by TideHand host.`,
                  });
                  return;
                }
                if (toolName === 'WebSearch' && profile.allowNativeWeb) {
                  client.tell('can_use_tool_result', { requestId, behavior: 'allow' });
                  return;
                }
                const isShell = CLAUDE_SHELL_TOOLS.has(toolName);
                const isWrite = CLAUDE_WRITE_TOOLS.has(toolName);
                const decision = evaluateNativeToolDecision({
                  profile,
                  toolName,
                  isWrite,
                  isShell,
                  input: toolInput,
                  dataRoot: input.dataRoot,
                });
                if (decision.action === 'allow') {
                  client.tell('can_use_tool_result', { requestId, behavior: 'allow' });
                  return;
                }
                if (decision.action === 'deny') {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: decision.reason ?? 'Blocked by TideHand policy.',
                  });
                  return;
                }
                if (isPreHook) {
                  // Defer interactive 'ask' decisions to canUseTool so the SDK awaits host approval cleanly.
                  client.tell('can_use_tool_result', { requestId, behavior: 'ask' });
                  return;
                }
                const releaseIdle = complete.hold();
                try {
                  const askFn = input.askApproval ?? input.ask;
                  const answer = await askFn({
                    type: 'tool_approval',
                    toolName,
                    toolLabel: toolName,
                    riskLevel: decision.riskLevel ?? 'medium',
                    argumentSummary: decision.argumentSummary ?? toolName,
                    ...(decision.reason ? { reason: decision.reason } : {}),
                  });
                  const allowed = answer.decision === 'allow' || answer.approved === true;
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: allowed ? 'allow' : 'deny',
                    ...(allowed ? {} : { message: 'Denied by user.' }),
                  });
                } catch {
                  client.tell('can_use_tool_result', {
                    requestId,
                    behavior: 'deny',
                    message: 'Approval request failed or was cancelled.',
                  });
                } finally {
                  releaseIdle();
                }
              })();
              return;
            }
            if (event.type === 'session') handle = str(event.id);
            if (event.type === 'delta' && typeof event.text === 'string') {
              input.accepted();
              text += event.text;
              input.delta(event.text);
            }
            if (event.type === 'reasoning' && typeof event.text === 'string') {
              input.accepted();
              input.reasoningDelta?.(event.text);
            }
            if (event.type === 'completed') {
              if (event.success === true) {
                input.accepted();
                const reportedCost =
                  !subscription && typeof event.totalCostUsd === 'number' ? event.totalCostUsd : undefined;
                const usage = normalizeAnthropicUsage(event.usage, reportedCost);
                complete.resolve({
                  text: text || str(event.text),
                  handle: input.sessionMode === 'new_ephemeral' ? undefined : handle,
                  ...(usage ? { usage } : {}),
                  accountFingerprint: input.connection.accountFingerprint,
                });
              } else if (!stopRequested) {
                const detail = str(event.text) ?? str(event.error);
                if (isRefusedSessionMessage(detail)) {
                  complete.reject(new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true));
                } else {
                  complete.reject(new RunError('MODEL_PROVIDER_FAILED', 'failed'));
                }
              }
            }
            if (event.type === 'ended' || event.type === 'failed') {
              const detail = str(event.error);
              if (event.type === 'failed' && isRefusedSessionMessage(detail)) {
                complete.reject(new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true));
              } else {
                complete.reject(new HostError('MODEL_RUNTIME_DISCONNECTED'));
              }
            }
          };
          try {
            if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            const allowedTools = bridge
              ? [...bridge.exposedNames].flatMap((name) => [name, `mcp__tidehand__${name}`])
              : [];
            const persist = input.sessionMode !== 'new_ephemeral';
            const resume = input.sessionMode === 'resume_owned' && input.handle ? input.handle : undefined;
            input.sent();
            input.onSteerReady?.(async (steered) => {
              if (input.signal.aborted || stopRequested) return false;
              try {
                await client.call('steer', { prompt: steered.content });
                return true;
              } catch {
                return false;
              }
            });
            const systemPrompt =
              input.messages
                .filter((message) => message.role === 'system')
                .map((message) => message.content.trim())
                .filter(Boolean)
                .join('\n\n') || undefined;
            const nonSystemMessages = input.messages.filter((message) => message.role !== 'system');
            const promptMessages = resume
              ? nonSystemMessages.length
                ? nonSystemMessages.slice(-1)
                : input.messages.slice(-1)
              : nonSystemMessages.length
                ? nonSystemMessages
                : input.messages;
            const nativeToolsEnabled = Boolean(
              input.executionProfile?.allowNativeFileTools && input.executionProfile.workspacePath,
            );
            const disallowedTools = nativeToolsEnabled
              ? [
                  ...CLAUDE_ALWAYS_DISALLOWED,
                  ...(!input.executionProfile?.allowNativeShell ? ['Bash'] : []),
                  ...(input.executionProfile?.planMode ? ['Write', 'Edit', 'MultiEdit'] : []),
                  ...(input.allowWebSearch !== true ? ['WebSearch', 'WebFetch'] : []),
                ]
              : [];
            await client.call('start', {
              prompt: wrapPromptEnvelope(promptMessages),
              systemPrompt,
              model: input.modelId,
              effort: input.effort,
              persist,
              resume,
              allowWebSearch: input.allowWebSearch === true,
              nativeToolsEnabled,
              ...(nativeToolsEnabled ? { cwd: input.executionProfile!.workspacePath, disallowedTools } : {}),
              mcpScript: bridge?.scriptPath,
              allowedTools,
            });
            return await complete.promise;
          } finally {
            input.onSteerReady?.(undefined);
            complete.clear();
          }
        } finally {
          client.close();
          bridge?.close();
        }
      });
    },
    close() {
      for (const controller of activeLogins.values()) controller.abort();
      activeLogins.clear();
    },
  };
}
