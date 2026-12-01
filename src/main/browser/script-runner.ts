import vm from 'node:vm';
import { HostError, type Data } from '../../shared/host';

export const MAX_BROWSER_SCRIPT_STEPS = 30;
export const DEFAULT_BROWSER_SCRIPT_TIMEOUT_MS = 15_000;
export const MAX_BROWSER_SCRIPT_TIMEOUT_MS = 20_000;
const MAX_SCRIPT_RESULT_CHARS = 24_000;
const MAX_LOG_LINES = 30;

export interface BrowserScriptHelpers {
  goto(url: string): Promise<Data>;
  snapshot(opts?: { interactiveOnly?: boolean; maxChars?: number }): Promise<Data>;
  read(opts?: { offset?: number; maxChars?: number }): Promise<Data>;
  click(refOrSelector: string): Promise<Data>;
  fill(refOrSelector: string, value: string): Promise<Data>;
  press(key: string): Promise<Data>;
  scroll(direction?: 'down' | 'up' | 'top' | 'bottom', amount?: number): Promise<Data>;
  wait(ms: number): Promise<Data>;
  url(): Promise<string>;
  title(): Promise<string>;
}

export interface RunBrowserScriptResult {
  result: unknown;
  logs: string[];
  stepsUsed: number;
  truncated?: boolean;
}

/**
 * Executes a short multi-step browser automation script inside a strict V8 VM
 * sandbox with zero host globals (`process`, `require`, `fetch`, `fs`) and
 * `codeGeneration: { strings: false, wasm: false }` to block constructor-chain
 * `Function(...)` escapes. Enforces both step budget (<=30 helper calls) and
 * wall-clock timeout (<=20s).
 */
export async function runSandboxedBrowserScript(
  code: string,
  helpers: BrowserScriptHelpers,
  options?: { timeoutMs?: number; maxSteps?: number; signal?: AbortSignal },
): Promise<RunBrowserScriptResult> {
  const timeoutMs = Math.max(
    1_000,
    Math.min(MAX_BROWSER_SCRIPT_TIMEOUT_MS, Math.trunc(options?.timeoutMs ?? DEFAULT_BROWSER_SCRIPT_TIMEOUT_MS)),
  );
  const maxSteps = Math.max(
    1,
    Math.min(MAX_BROWSER_SCRIPT_STEPS, Math.trunc(options?.maxSteps ?? MAX_BROWSER_SCRIPT_STEPS)),
  );
  const signal = options?.signal;

  if (signal?.aborted) throw new HostError('RUN_CANCELLED');

  let stepsUsed = 0;
  let timedOut = false;
  const logs: string[] = [];

  const guardStep = () => {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');
    if (timedOut) throw new HostError('BROWSER_SCRIPT_TIMEOUT', { timeoutMs });
    if (stepsUsed >= maxSteps) {
      throw new HostError('BROWSER_SCRIPT_STEP_LIMIT', { maxSteps });
    }
    stepsUsed++;
  };

  const safeCopy = <T>(val: T): T => {
    try {
      return JSON.parse(JSON.stringify(val)) as T;
    } catch {
      return undefined as T;
    }
  };

  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.goto = async (url: unknown) => {
    guardStep();
    return safeCopy(await helpers.goto(String(url ?? '')));
  };
  sandbox.snapshot = async (opts?: unknown) => {
    guardStep();
    const o = opts && typeof opts === 'object' ? (opts as { interactiveOnly?: boolean; maxChars?: number }) : undefined;
    return safeCopy(await helpers.snapshot(o));
  };
  sandbox.read = async (opts?: unknown) => {
    guardStep();
    const o = opts && typeof opts === 'object' ? (opts as { offset?: number; maxChars?: number }) : undefined;
    return safeCopy(await helpers.read(o));
  };
  sandbox.click = async (target: unknown) => {
    guardStep();
    return safeCopy(await helpers.click(String(target ?? '')));
  };
  sandbox.fill = async (target: unknown, value: unknown) => {
    guardStep();
    return safeCopy(await helpers.fill(String(target ?? ''), String(value ?? '')));
  };
  sandbox.press = async (key: unknown) => {
    guardStep();
    return safeCopy(await helpers.press(String(key ?? 'Enter')));
  };
  sandbox.scroll = async (direction?: unknown, amount?: unknown) => {
    guardStep();
    const dir = direction === 'up' || direction === 'top' || direction === 'bottom' ? direction : 'down';
    const amt = typeof amount === 'number' && Number.isFinite(amount) ? amount : undefined;
    return safeCopy(await helpers.scroll(dir, amt));
  };
  sandbox.wait = async (ms: unknown) => {
    guardStep();
    const n = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(50, Math.min(5_000, Math.trunc(ms))) : 300;
    return safeCopy(await helpers.wait(n));
  };
  sandbox.sleep = sandbox.wait;
  sandbox.url = async () => {
    guardStep();
    return await helpers.url();
  };
  sandbox.title = async () => {
    guardStep();
    return await helpers.title();
  };
  sandbox.log = (...args: unknown[]) => {
    if (logs.length >= MAX_LOG_LINES) return;
    const line = args
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join(' ')
      .slice(0, 500);
    logs.push(line);
  };

  // Disallow string-based code generation (Function / eval) inside the VM context.
  const context = vm.createContext(sandbox, {
    name: 'tidehand-browser-script',
    codeGeneration: { strings: false, wasm: false },
  });

  const wrapped = `'use strict'; (async () => {\n${code}\n})()`;
  let script: vm.Script;
  try {
    script = new vm.Script(wrapped, { filename: 'browser-script.js' });
  } catch (err) {
    throw new HostError('BROWSER_SCRIPT_SYNTAX_ERROR', {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const execPromise = Promise.resolve(
      script.runInContext(context, {
        timeout: Math.min(timeoutMs, 5_000),
        breakOnSigint: true,
      }),
    );

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new HostError('BROWSER_SCRIPT_TIMEOUT', { timeoutMs }));
      }, timeoutMs);
      timer.unref?.();
      if (signal) {
        onAbort = () => reject(new HostError('RUN_CANCELLED'));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    const rawResult = await Promise.race([execPromise, timeoutPromise]);
    const safeResult = rawResult === undefined ? null : safeCopy(rawResult);
    const serialized = JSON.stringify(safeResult ?? null);
    if (serialized && serialized.length > MAX_SCRIPT_RESULT_CHARS) {
      return {
        result: serialized.slice(0, MAX_SCRIPT_RESULT_CHARS),
        logs,
        stepsUsed,
        truncated: true,
      };
    }
    return {
      result: safeResult ?? null,
      logs,
      stepsUsed,
    };
  } catch (err) {
    if (err instanceof HostError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/timed out/i.test(msg)) {
      throw new HostError('BROWSER_SCRIPT_TIMEOUT', { timeoutMs });
    }
    throw new HostError('BROWSER_SCRIPT_FAILED', { message: msg.slice(0, 400) });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
