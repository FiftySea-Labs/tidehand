// Isolated worker script hosting Claude execution with strict permission isolation:
// native built-in tools are disabled unless explicitly enabled by TideHand's execution
// profile, project/user settings are ignored (`settingSources: []` / `--setting-sources ""`),
// and controlled MCP calls route exclusively through TideHand's per-run bridge.
//
// Supports two launch modes:
//   1. Native CLI mode: `node adapter.mjs --cli <claude-binary>` (zero bundled SDK required)
//   2. SDK module mode: `node adapter.mjs <sdk-entry.mjs> [claude-binary]`

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const MAX_GUARD_TOOL_OUTPUT_CHARS = 32_000;
const POST_COMPACT_SKILL_RELOAD_NOTE =
  'TideHand runtime note (not a user message): If the Skill tool output starts with "(Reload of", it is a cached copy saved before context compaction and the skill file may have changed. Call the Skill tool (or TideHand read_skill) one more time now to read the current file and follow the fresh instructions. Do not mention this note.';

function buildTidehandMcpServers(frame) {
  const mcpHttp = frame?.mcpHttp && typeof frame.mcpHttp === 'object' ? frame.mcpHttp : undefined;
  if (typeof mcpHttp?.url === 'string' && mcpHttp.url.trim()) {
    const headers =
      mcpHttp.headers && typeof mcpHttp.headers === 'object' && !Array.isArray(mcpHttp.headers)
        ? mcpHttp.headers
        : undefined;
    return {
      tidehand: {
        type: 'http',
        url: mcpHttp.url.trim(),
        ...(headers ? { headers } : {}),
      },
    };
  }
  if (typeof frame?.mcpScript === 'string' && frame.mcpScript.trim()) {
    return {
      tidehand: {
        command: process.execPath,
        args: [frame.mcpScript.trim()],
      },
    };
  }
  return {};
}

function extractGuardToolOutput(content) {
  if (typeof content === 'string') {
    return content.length > MAX_GUARD_TOOL_OUTPUT_CHARS ? content.slice(0, MAX_GUARD_TOOL_OUTPUT_CHARS) : content;
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
    }
    const joined = parts.join('\n');
    return joined.length > MAX_GUARD_TOOL_OUTPUT_CHARS ? joined.slice(0, MAX_GUARD_TOOL_OUTPUT_CHARS) : joined;
  }
  if (content && typeof content === 'object') {
    try {
      const serialized = JSON.stringify(content);
      if (typeof serialized === 'string') {
        return serialized.length > MAX_GUARD_TOOL_OUTPUT_CHARS
          ? serialized.slice(0, MAX_GUARD_TOOL_OUTPUT_CHARS)
          : serialized;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function mergeStreamUsage(base, incoming) {
  if (!incoming || typeof incoming !== 'object') return base;
  const next = { ...(base ?? {}) };
  let updated = false;
  for (const key of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const val = incoming[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      if (val > 0 || next[key] === undefined) {
        next[key] = val;
        updated = true;
      }
    }
  }
  const outVal = incoming.output_tokens;
  if (typeof outVal === 'number' && Number.isFinite(outVal) && outVal >= 0) {
    next.output_tokens = Math.max(next.output_tokens ?? 0, outVal);
    updated = true;
  }
  return updated ? next : base;
}

function createMessageObserver() {
  let lastToolStreamAt = 0;
  let lastRootStopReason;
  let currentMessageUsage;
  let currentMessageId;
  return {
    observe(message) {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'system' && message.subtype === 'compact_boundary') {
        emit({ type: 'compaction', phase: 'end' });
        return;
      }
      if (message.type === 'stream_event' && !message.parent_tool_use_id) {
        const eventType = message.event?.type;
        if (eventType === 'message_start') {
          currentMessageId = typeof message.event?.message?.id === 'string' ? message.event.message.id : undefined;
          currentMessageUsage = mergeStreamUsage(undefined, message.event?.message?.usage);
          emit({ type: 'tool_preparing_end' });
          emit({ type: 'assistant_turn_start' });
          return;
        }
        if (eventType === 'message_stop' || eventType === 'content_block_stop') {
          emit({ type: 'tool_preparing_end' });
          return;
        }
        if (eventType === 'message_delta' && message.event?.usage && typeof message.event.usage === 'object') {
          currentMessageUsage = mergeStreamUsage(currentMessageUsage, message.event.usage);
          if (currentMessageUsage) {
            emit({
              type: 'usage',
              usage: { ...currentMessageUsage },
              ...(currentMessageId ? { messageId: currentMessageId } : {}),
            });
          }
          return;
        }
        if (eventType === 'content_block_start') {
          const blockType = message.event?.content_block?.type;
          const blockName = message.event?.content_block?.name;
          if (blockType === 'tool_use' || blockType === 'server_tool_use' || blockType === 'mcp_tool_use') {
            const now = Date.now();
            if (now - lastToolStreamAt >= 5_000) {
              lastToolStreamAt = now;
              emit({ type: 'activity', source: 'claude_tool_stream' });
            }
            if (typeof blockName === 'string' && blockName) {
              emit({ type: 'tool_preparing_start', toolName: blockName });
            }
            return;
          }
          if (blockType === 'text' || blockType === 'thinking' || blockType === 'redacted_thinking') {
            emit({ type: 'tool_preparing_end' });
            return;
          }
        }
        if (
          eventType === 'content_block_delta' &&
          message.event?.delta?.type === 'input_json_delta' &&
          typeof message.event?.delta?.partial_json === 'string'
        ) {
          emit({ type: 'tool_preparing_delta', delta: message.event.delta.partial_json });
          return;
        }
      }
      const parentToolUseId =
        typeof message.parent_tool_use_id === 'string' && message.parent_tool_use_id
          ? message.parent_tool_use_id
          : undefined;
      if (message.type === 'assistant' && message.message && typeof message.message === 'object') {
        if (message.message.model === '<synthetic>') return;
        if (!parentToolUseId) {
          lastRootStopReason =
            typeof message.message.stop_reason === 'string' ? message.message.stop_reason : undefined;
        }
        if (Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (
              block &&
              typeof block === 'object' &&
              block.type === 'tool_use' &&
              typeof block.id === 'string' &&
              typeof block.name === 'string'
            ) {
              emit({
                type: 'native_tool_use',
                id: block.id,
                name: block.name,
                input: block.input && typeof block.input === 'object' ? block.input : {},
                ...(parentToolUseId ? { parentToolUseId } : {}),
              });
            }
          }
        }
        return;
      }
      if (message.type === 'user' && Array.isArray(message.message?.content)) {
        if (!parentToolUseId) lastRootStopReason = undefined;
        for (const block of message.message.content) {
          if (
            block &&
            typeof block === 'object' &&
            block.type === 'tool_result' &&
            typeof block.tool_use_id === 'string'
          ) {
            emit({
              type: 'native_tool_result',
              id: block.tool_use_id,
              output: extractGuardToolOutput(block.content),
              isError: block.is_error === true,
              ...(parentToolUseId ? { parentToolUseId } : {}),
            });
          }
        }
      }
    },
    stopReason() {
      return lastRootStopReason;
    },
    mergeAssistantUsage(messageId, usage) {
      const merged =
        messageId && messageId === currentMessageId
          ? mergeStreamUsage(currentMessageUsage, usage)
          : mergeStreamUsage(undefined, usage);
      if (messageId && messageId === currentMessageId) currentMessageUsage = merged;
      return merged ?? usage;
    },
  };
}
const cliMode = process.argv[2] === '--cli';
const claudeBinaryPath = cliMode ? process.argv[3] : process.argv[3];
const sdk = cliMode ? null : await import(pathToFileURL(process.argv[2]).href);

let query;
let activeChild;
let running = false;
let stopRequested = false;
let pushSteer;
let closePrompt;
const pendingCanUse = new Map();
let canUseCounter = 0;

const requestHostCheck = (eventType, toolName, toolInput) => {
  const requestId = `cu_${++canUseCounter}`;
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

async function runCliSession(frame, opts) {
  const isCompact = opts.compact === true;
  const allowWebSearch = !isCompact && frame.allowWebSearch === true;
  const nativeToolsEnabled = !isCompact && frame.nativeToolsEnabled === true;
  const allowedTools = new Set(isCompact ? [] : Array.isArray(frame.allowedTools) ? frame.allowedTools : []);
  if (allowWebSearch) allowedTools.add('WebSearch');
  const disallowedTools = isCompact
    ? []
    : Array.isArray(frame.disallowedTools)
      ? frame.disallowedTools.filter((name) => typeof name === 'string' && name.trim().length > 0)
      : [];
  const deniedMcpServers = isCompact
    ? []
    : Array.isArray(frame.deniedMcpServers)
      ? frame.deniedMcpServers.filter((name) => typeof name === 'string' && name.trim().length > 0)
      : [];

  let tempDir;
  const args = [
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    nativeToolsEnabled ? 'default' : 'dontAsk',
  ];
  if (!isCompact) args.push('--include-partial-messages');
  if (typeof frame.model === 'string' && frame.model.trim()) args.push('--model', frame.model.trim());
  if (!isCompact && typeof frame.effort === 'string' && frame.effort.trim() && frame.effort.trim() !== 'none') {
    args.push('--effort', frame.effort.trim());
  }
  if (typeof frame.resume === 'string' && frame.resume.trim()) args.push('--resume', frame.resume.trim());
  if (!isCompact && frame.persist !== true) args.push('--no-session-persistence');
  if (!isCompact && typeof frame.systemPrompt === 'string' && frame.systemPrompt.length > 0) {
    args.push('--append-system-prompt', frame.systemPrompt);
  }
  if (!nativeToolsEnabled) {
    args.push('--tools', allowWebSearch ? 'WebSearch' : '');
  }
  if (nativeToolsEnabled && disallowedTools.length > 0) {
    args.push('--disallowedTools', disallowedTools.join(','));
  }
  const settingsPayload = {};
  if (deniedMcpServers.length > 0) {
    settingsPayload.deniedMcpServers = deniedMcpServers.map((serverName) => ({ serverName }));
  }
  if (!isCompact && frame.sandbox && typeof frame.sandbox === 'object' && !Array.isArray(frame.sandbox)) {
    settingsPayload.sandbox = frame.sandbox;
  }
  if (Object.keys(settingsPayload).length > 0) {
    args.push('--settings', JSON.stringify(settingsPayload));
  }
  const cliMcpServers = isCompact ? {} : buildTidehandMcpServers(frame);
  if (Object.keys(cliMcpServers).length > 0) {
    tempDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-mcp-'));
    const mcpPath = join(tempDir, 'mcp.json');
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: cliMcpServers }), { mode: 0o600 });
    args.push('--mcp-config', mcpPath);
  }

  const cwd = typeof frame.cwd === 'string' && frame.cwd ? frame.cwd : process.cwd();
  const child = spawn(claudeBinaryPath, args, {
    cwd,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  activeChild = child;

  const writeLine = (payload) => {
    if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  let closed = false;
  closePrompt = () => {
    if (closed) return;
    closed = true;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
  };
  pushSteer = (text) => {
    if (closed) return;
    writeLine({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
  };

  let compactBoundarySeen = false;
  let resultEmitted = false;
  let stderrTail = '';
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
  });

  const outLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const handleCanUse = async (reqId, req) => {
    const toolName = typeof req?.tool_name === 'string' ? req.tool_name : '';
    const toolInput = req?.input && typeof req.input === 'object' ? req.input : {};
    let decision;
    if (toolName && allowedTools.has(toolName)) {
      decision = { behavior: 'allow', updatedInput: toolInput };
    } else if (nativeToolsEnabled && toolName) {
      const pre = await requestHostCheck('pre_tool_use', toolName, toolInput);
      if (pre.behavior === 'deny') {
        decision = { behavior: 'deny', message: pre.message || 'Blocked by TideHand policy' };
      } else if (pre.behavior === 'allow') {
        decision = { behavior: 'allow', updatedInput: toolInput };
      } else {
        const res = await requestHostCheck('can_use_tool', toolName, toolInput);
        decision =
          res.behavior === 'allow'
            ? { behavior: 'allow', updatedInput: toolInput }
            : { behavior: 'deny', message: res.message || 'Denied by TideHand policy' };
      }
    } else {
      decision = { behavior: 'deny', message: 'Tool unavailable outside TideHand controlled bridge' };
    }
    writeLine({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: reqId,
        response: decision,
      },
    });
  };

  const observer = createMessageObserver();
  outLines.on('line', (raw) => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'control_request' && message.request?.subtype === 'can_use_tool' && message.request_id) {
      void handleCanUse(message.request_id, message.request);
      return;
    }
    observer.observe(message);
    if (message.type === 'system' && message.subtype === 'init' && typeof message.session_id === 'string') {
      emit({ type: 'session', id: message.session_id });
    } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
      compactBoundarySeen = true;
    } else if (message.type === 'stream_event' && message.event?.delta?.type === 'text_delta') {
      emit({ type: 'delta', text: message.event.delta.text });
    } else if (message.type === 'stream_event' && message.event?.delta?.type === 'thinking_delta') {
      emit({ type: 'reasoning', text: message.event.delta.thinking });
    } else if (
      message.type === 'assistant' &&
      !message.parent_tool_use_id &&
      message.message?.model !== '<synthetic>' &&
      message.message?.usage
    ) {
      const msgId = typeof message.message?.id === 'string' ? message.message.id : undefined;
      emit({
        type: 'usage',
        usage: observer.mergeAssistantUsage(msgId, message.message.usage),
        ...(msgId ? { messageId: msgId } : {}),
      });
    } else if (message.type === 'result') {
      resultEmitted = true;
      closePrompt?.();
      emit({
        type: 'completed',
        success: message.subtype === 'success' && !message.is_error,
        ...(isCompact ? { compactBoundarySeen } : {}),
        ...(observer.stopReason() ? { stopReason: observer.stopReason() } : {}),
        text: typeof message.result === 'string' ? message.result : undefined,
        error: Array.isArray(message.errors) ? message.errors.filter(Boolean).join('; ') : undefined,
        usage: message.usage,
        totalCostUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : undefined,
      });
    }
  });

  writeLine({ type: 'control_request', request_id: 'th-init', request: { subtype: 'initialize' } });
  const initialContent =
    Array.isArray(frame.contentBlocks) && frame.contentBlocks.length > 0 ? frame.contentBlocks : frame.prompt;
  const initialPrompt = isCompact
    ? `/compact${typeof frame.instructions === 'string' && frame.instructions.trim() ? ` ${frame.instructions.trim()}` : ''}`
    : initialContent;
  writeLine({ type: 'user', message: { role: 'user', content: initialPrompt }, parent_tool_use_id: null });
  if (isCompact) closePrompt?.();

  await new Promise((resolve) => {
    child.once('error', (err) => {
      if (!resultEmitted) {
        if (stopRequested) emit({ type: 'ended', stopped: true });
        else emit({ type: 'failed', error: err instanceof Error ? err.message : 'Claude CLI failed' });
      }
      resolve();
    });
    child.once('close', (code, signal) => {
      if (!resultEmitted && stopRequested) {
        emit({ type: 'ended', stopped: true });
      } else if (!resultEmitted && ((code !== null && code !== 0) || Boolean(signal))) {
        const stderrSummary = stderrTail.trim();
        const error = signal
          ? `Claude CLI terminated by signal ${signal}${signal === 'SIGKILL' ? ' (possible OOM / out-of-memory kill)' : ''}${stderrSummary ? `: ${stderrSummary}` : ''}`
          : stderrSummary || `Claude CLI exited with code ${code ?? 'unknown'}`;
        emit({ type: 'failed', error, ...(signal ? { signal } : {}), ...(code !== null ? { exitCode: code } : {}) });
      } else {
        emit({ type: 'ended' });
      }
      resolve();
    });
  }).finally(() => {
    outLines.close();
    if (activeChild === child) activeChild = undefined;
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', async (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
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
  if (frame.type === 'ready') {
    return reply(cliMode ? Boolean(claudeBinaryPath) : typeof sdk?.query === 'function', {});
  }
  if (frame.type === 'stop') {
    stopRequested = true;
    closePrompt?.();
    for (const waiter of pendingCanUse.values()) waiter({ behavior: 'deny', message: 'Run stopped' });
    pendingCanUse.clear();
    try {
      if (activeChild) {
        try {
          if (activeChild.stdin && !activeChild.stdin.destroyed && !activeChild.stdin.writableEnded) {
            activeChild.stdin.write(
              `${JSON.stringify({ type: 'control_request', request_id: 'th-interrupt', request: { subtype: 'interrupt' } })}\n`,
            );
          }
        } catch {
          // ignore
        }
        activeChild.kill('SIGTERM');
      }
      if (query) await query.interrupt();
      reply(true, {});
    } catch {
      reply(false, {});
    }
    return;
  }
  if (frame.type === 'steer') {
    if (!running || !pushSteer || typeof frame.prompt !== 'string') return reply(false, { ok: false });
    pushSteer(frame.prompt);
    return reply(true, { ok: true });
  }
  if (frame.type === 'compact') {
    if (running || typeof frame.resume !== 'string' || !frame.resume.trim()) return reply(false, {});
    running = true;
    stopRequested = false;
    reply(true, {});
    try {
      if (cliMode) {
        await runCliSession(frame, { compact: true });
      } else {
        const focus =
          typeof frame.instructions === 'string' && frame.instructions.trim() ? ` ${frame.instructions.trim()}` : '';
        const compactPrompt = `/compact${focus}`;
        async function* singleCompactPrompt() {
          yield { type: 'user', message: { role: 'user', content: compactPrompt }, parent_tool_use_id: null };
        }
        query = sdk.query({
          prompt: singleCompactPrompt(),
          options: {
            ...(claudeBinaryPath ? { pathToClaudeCodeExecutable: claudeBinaryPath } : {}),
            cwd: typeof frame.cwd === 'string' && frame.cwd ? frame.cwd : process.cwd(),
            model: frame.model,
            env: process.env,
            includePartialMessages: false,
            persistSession: true,
            resume: frame.resume.trim(),
            settingSources: [],
            strictMcpConfig: true,
            tools: [],
            mcpServers: {},
            permissionMode: 'dontAsk',
            canUseTool: async () => ({ behavior: 'deny', message: 'Tools disabled during compaction' }),
          },
        });
        let compactBoundarySeen = false;
        for await (const message of query) {
          if (message.type === 'system' && message.subtype === 'init' && typeof message.session_id === 'string') {
            emit({ type: 'session', id: message.session_id });
          } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
            compactBoundarySeen = true;
          } else if (message.type === 'result') {
            emit({
              type: 'completed',
              success: message.subtype === 'success' && !message.is_error,
              compactBoundarySeen,
              text: typeof message.result === 'string' ? message.result : undefined,
              error: Array.isArray(message.errors) ? message.errors.filter(Boolean).join('; ') : undefined,
              usage: message.usage,
              totalCostUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : undefined,
            });
          }
        }
        emit(stopRequested ? { type: 'ended', stopped: true } : { type: 'ended' });
      }
    } catch (error) {
      if (stopRequested) emit({ type: 'ended', stopped: true });
      else emit({ type: 'failed', error: error instanceof Error ? error.message : 'SDK compact failed' });
    } finally {
      running = false;
      query = undefined;
    }
    return;
  }
  if (frame.type !== 'start' || running) return reply(false, {});
  running = true;
  stopRequested = false;
  reply(true, {});

  try {
    if (cliMode) {
      await runCliSession(frame, { compact: false });
      return;
    }
    const allowWebSearch = frame.allowWebSearch === true;
    const nativeToolsEnabled = frame.nativeToolsEnabled === true;
    const allowedTools = new Set(Array.isArray(frame.allowedTools) ? frame.allowedTools : []);
    if (allowWebSearch) allowedTools.add('WebSearch');
    const disallowedTools = Array.isArray(frame.disallowedTools) ? frame.disallowedTools : [];
    const deniedMcpServers = Array.isArray(frame.deniedMcpServers)
      ? frame.deniedMcpServers.filter((name) => typeof name === 'string' && name.trim().length > 0)
      : [];
    const mcpServers = buildTidehandMcpServers(frame);
    const initialContent =
      Array.isArray(frame.contentBlocks) && frame.contentBlocks.length > 0 ? frame.contentBlocks : frame.prompt;
    const pendingPrompts = [initialContent];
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
        const next = await new Promise((resolve) => {
          waitingResolve = resolve;
        });
        if (next === null) break;
        yield { type: 'user', message: { role: 'user', content: next }, parent_tool_use_id: null };
      }
    }

    const compactContext = typeof frame.compactContext === 'string' ? frame.compactContext.trim() : '';
    const hooks = {};
    if (nativeToolsEnabled) {
      hooks.PostToolUse = [
        {
          matcher: 'Skill',
          hooks: [
            async () => ({
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'PostToolUse',
                additionalContext: POST_COMPACT_SKILL_RELOAD_NOTE,
              },
            }),
          ],
        },
      ];
    }
    if (nativeToolsEnabled) {
      hooks.PreToolUse = [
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
                  continue: true,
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
      ];
    }
    if (compactContext) {
      hooks.SessionStart = [
        {
          matcher: 'compact',
          hooks: [
            async () => ({
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'SessionStart',
                additionalContext: compactContext,
              },
            }),
          ],
        },
      ];
    }

    const sdkSettings = {};
    if (deniedMcpServers.length > 0) {
      sdkSettings.deniedMcpServers = deniedMcpServers.map((serverName) => ({ serverName }));
    }
    if (frame.sandbox && typeof frame.sandbox === 'object' && !Array.isArray(frame.sandbox)) {
      sdkSettings.sandbox = frame.sandbox;
    }

    query = sdk.query({
      prompt: prompt(),
      options: {
        ...(claudeBinaryPath ? { pathToClaudeCodeExecutable: claudeBinaryPath } : {}),
        cwd: typeof frame.cwd === 'string' && frame.cwd ? frame.cwd : process.cwd(),
        model: frame.model,
        env: process.env,
        includePartialMessages: true,
        persistSession: frame.persist === true,
        resume: frame.resume || undefined,
        effort: frame.effort && frame.effort !== 'none' ? frame.effort : undefined,
        ...(typeof frame.systemPrompt === 'string' && frame.systemPrompt.length > 0
          ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: frame.systemPrompt } }
          : {}),
        settingSources: [],
        strictMcpConfig: true,
        tools: nativeToolsEnabled ? { type: 'preset', preset: 'claude_code' } : allowWebSearch ? ['WebSearch'] : [],
        ...(nativeToolsEnabled && disallowedTools.length > 0 ? { disallowedTools } : {}),
        ...(Object.keys(sdkSettings).length > 0 ? { settings: sdkSettings } : {}),
        ...(Object.keys(hooks).length > 0 ? { hooks } : {}),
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

    const sdkObserver = createMessageObserver();
    for await (const message of query) {
      sdkObserver.observe(message);
      if (message.type === 'system' && message.subtype === 'init') {
        emit({ type: 'session', id: message.session_id });
      } else if (message.type === 'stream_event' && message.event?.delta?.type === 'text_delta') {
        emit({ type: 'delta', text: message.event.delta.text });
      } else if (message.type === 'stream_event' && message.event?.delta?.type === 'thinking_delta') {
        emit({ type: 'reasoning', text: message.event.delta.thinking });
      } else if (
        message.type === 'assistant' &&
        !message.parent_tool_use_id &&
        message.message?.model !== '<synthetic>' &&
        message.message?.usage
      ) {
        const msgId = typeof message.message?.id === 'string' ? message.message.id : undefined;
        emit({
          type: 'usage',
          usage: sdkObserver.mergeAssistantUsage(msgId, message.message.usage),
          ...(msgId ? { messageId: msgId } : {}),
        });
      } else if (message.type === 'result') {
        closePrompt?.();
        emit({
          type: 'completed',
          success: message.subtype === 'success' && !message.is_error,
          ...(sdkObserver.stopReason() ? { stopReason: sdkObserver.stopReason() } : {}),
          text: message.result,
          error: Array.isArray(message.errors) ? message.errors.filter(Boolean).join('; ') : undefined,
          usage: message.usage,
          totalCostUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : undefined,
        });
      }
    }
    closePrompt?.();
    emit(stopRequested ? { type: 'ended', stopped: true } : { type: 'ended' });
  } catch (error) {
    if (stopRequested) emit({ type: 'ended', stopped: true });
    else emit({ type: 'failed', error: error instanceof Error ? error.message : 'SDK failed' });
  } finally {
    running = false;
    query = undefined;
  }
});
