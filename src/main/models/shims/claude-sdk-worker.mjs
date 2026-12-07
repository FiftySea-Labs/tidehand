// Isolated worker script hosting Claude Agent SDK with strict permission isolation:
// native built-in tools are disabled unless explicitly enabled by TideHand's execution
// profile, project/user settings are ignored (`settingSources: []`), and controlled
// MCP calls route exclusively through TideHand's per-run bridge.

import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let query;
let running = false;
let pushSteer;
let closePrompt;
const pendingCanUse = new Map();
let canUseCounter = 0;

const sdk = await import(pathToFileURL(process.argv[2]).href);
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
  if (frame.type === 'ready') return reply(typeof sdk.query === 'function', {});
  if (frame.type === 'stop') {
    closePrompt?.();
    for (const waiter of pendingCanUse.values()) waiter({ behavior: 'deny', message: 'Run stopped' });
    pendingCanUse.clear();
    try {
      if (query) await query.interrupt();
      reply(true, {});
    } catch {
      reply(false, {});
    }
    return;
  }
  if (frame.type === 'steer') {
    if (!running || !pushSteer || typeof frame.prompt !== 'string') return reply(false, {});
    pushSteer(frame.prompt);
    return reply(true, {});
  }
  if (frame.type === 'compact') {
    if (running || typeof frame.resume !== 'string' || !frame.resume.trim()) return reply(false, {});
    running = true;
    reply(true, {});
    try {
      const focus =
        typeof frame.instructions === 'string' && frame.instructions.trim() ? ` ${frame.instructions.trim()}` : '';
      const compactPrompt = `/compact${focus}`;
      async function* singleCompactPrompt() {
        yield { type: 'user', message: { role: 'user', content: compactPrompt }, parent_tool_use_id: null };
      }
      query = sdk.query({
        prompt: singleCompactPrompt(),
        options: {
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
      emit({ type: 'ended' });
    } catch (error) {
      emit({ type: 'failed', error: error instanceof Error ? error.message : 'SDK compact failed' });
    } finally {
      running = false;
      query = undefined;
    }
    return;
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
    const deniedMcpServers = Array.isArray(frame.deniedMcpServers)
      ? frame.deniedMcpServers.filter((name) => typeof name === 'string' && name.trim().length > 0)
      : [];
    const mcpServers = frame.mcpScript ? { tidehand: { command: process.execPath, args: [frame.mcpScript] } } : {};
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
        const next = await new Promise((resolve) => {
          waitingResolve = resolve;
        });
        if (next === null) break;
        yield { type: 'user', message: { role: 'user', content: next }, parent_tool_use_id: null };
      }
    }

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
        tools: nativeToolsEnabled ? { type: 'preset', preset: 'claude_code' } : allowWebSearch ? ['WebSearch'] : [],
        ...(nativeToolsEnabled && disallowedTools.length > 0 ? { disallowedTools } : {}),
        ...(deniedMcpServers.length > 0
          ? { settings: { deniedMcpServers: deniedMcpServers.map((serverName) => ({ serverName })) } }
          : {}),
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
