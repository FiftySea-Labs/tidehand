import { HostError, type Data, type Execution, type Models } from '../../src/shared/host';

export interface FakeModelToolCallSpec {
  name: string;
  input?: Data;
}

export interface FakeModelAskSpec {
  kind: 'approval' | 'input';
  details: Data;
}

export interface FakeModelStep {
  /** Streamed assistant text chunks emitted in order via `execution.delta`. */
  chunks?: string[];
  /** Convenience single text reply when `chunks` is omitted. */
  text?: string;
  /** Optional host tools invoked sequentially before emitting the final text. */
  toolCalls?: FakeModelToolCallSpec[];
  /** Optional interactive approval/input prompt raised during the turn. */
  ask?: FakeModelAskSpec;
  /** Optional error thrown to simulate provider/quota/network failures. */
  error?: Error | { code: string; message?: string };
  /** When true, holds the turn open until `execution.signal` aborts. */
  waitForAbort?: boolean;
  /** Optional model identifier stamped on the recorded attempt. */
  modelId?: string;
  /** Optional custom imperative handler overriding declarative fields. */
  handle?: (execution: Execution) => Promise<Data | undefined>;
}

export interface RecordedModelCall {
  index: number;
  runId: string;
  executorKind: string;
  executorId: string;
  trigger: string;
  systemText: string;
  messages: Array<{ role: string; text: string }>;
  toolNames: string[];
  toolResults: Array<{ name: string; result?: unknown; error?: string }>;
  askResult?: unknown;
}

export interface FakeModelScript {
  execute: Models['execute'];
  calls: RecordedModelCall[];
  pushSteps(...steps: FakeModelStep[]): void;
  reset(steps?: FakeModelStep[]): void;
}

/**
 * Creates a deterministic, zero-network `Models['execute']` script for behavioral
 * host and Golden Path characterization tests.
 */
export function createFakeModelScript(initialSteps: FakeModelStep[] = []): FakeModelScript {
  let queue: FakeModelStep[] = [...initialSteps];
  const calls: RecordedModelCall[] = [];

  const execute: Models['execute'] = async (execution) => {
    const step = queue.length > 1 ? queue.shift()! : (queue[0] ?? { text: 'ok' });
    const extractMessageText = (msg: { content?: unknown; text?: unknown } | undefined): string => {
      if (!msg) return '';
      if (typeof msg.content === 'string') return msg.content;
      if (typeof msg.text === 'string') return msg.text;
      return '';
    };
    const systemMsg = execution.prepared.messages.find((m) => m.role === 'system');
    const record: RecordedModelCall = {
      index: calls.length,
      runId: execution.run.id,
      executorKind: execution.run.request.executor.kind,
      executorId: execution.run.request.executor.id,
      trigger: execution.run.request.trigger,
      systemText: extractMessageText(systemMsg as { content?: unknown; text?: unknown }),
      messages: execution.prepared.messages.map((m) => ({
        role: String(m.role),
        text: extractMessageText(m as { content?: unknown; text?: unknown }),
      })),
      toolNames: (execution.prepared.tools ?? []).map((t) => t.name),
      toolResults: [],
    };
    calls.push(record);

    const attempt = execution.attempt({ modelId: step.modelId ?? 'fake-model' });
    execution.phase(attempt, 'send_intent');

    if (step.handle) {
      execution.phase(attempt, 'accepted');
      const custom = await step.handle(execution);
      execution.phase(attempt, 'terminal');
      return (custom ?? {}) as Data;
    }

    if (step.error) {
      execution.phase(attempt, 'terminal');
      const err =
        step.error instanceof Error
          ? step.error
          : new HostError(step.error.code, step.error.message ? { message: step.error.message } : undefined);
      throw err;
    }

    execution.phase(attempt, 'accepted');

    if (step.toolCalls) {
      for (let i = 0; i < step.toolCalls.length; i++) {
        const call = step.toolCalls[i]!;
        const callId = `fake-call-${record.index}-${i}`;
        try {
          const result = await execution.callTool(attempt, callId, call.name, call.input ?? {});
          record.toolResults.push({ name: call.name, result });
        } catch (err) {
          record.toolResults.push({
            name: call.name,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      }
    }

    if (step.ask) {
      record.askResult = await execution.ask(step.ask.kind, step.ask.details);
    }

    if (step.chunks) {
      for (const chunk of step.chunks) {
        if (execution.signal.aborted) break;
        execution.delta(chunk);
      }
    } else if (step.text !== undefined) {
      execution.delta(step.text);
    }

    if (step.waitForAbort) {
      await new Promise<void>((resolve) => {
        if (execution.signal.aborted) {
          resolve();
          return;
        }
        execution.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }

    execution.phase(attempt, 'terminal');
    return {};
  };

  return {
    execute,
    calls,
    pushSteps(...steps: FakeModelStep[]) {
      queue.push(...steps);
    },
    reset(steps: FakeModelStep[] = []) {
      queue = [...steps];
      calls.length = 0;
    },
  };
}
