import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createCoreHost, type CoreHost, type CoreHostRemoteOptions } from '../../src/main/core/host';
import type { SecretBackend } from '../../src/main/core/secrets';
import { createDomains } from '../../src/main/domains';
import type { Data, HostChangeDetail, HostResponse, Models, Run } from '../../src/shared/host';
import { createFakeModelScript, type FakeModelScript, type FakeModelStep } from './fake-model';

const POLLUTANT_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'CODEX_HOME',
  'TIDEHAND_RELAY_URL',
] as const;

/**
 * In-memory reversible SecretBackend for hermetic host tests without OS Keychain prompts.
 */
export function createMemorySecretBackend(): SecretBackend {
  return {
    async isAvailable() {
      return true;
    },
    async encrypt(plaintext: string) {
      return Buffer.from(`mem:${Buffer.from(plaintext, 'utf8').toString('base64')}`, 'utf8');
    },
    async decrypt(ciphertext: Buffer) {
      const raw = ciphertext.toString('utf8');
      const payload = raw.startsWith('mem:') ? raw.slice(4) : raw;
      return {
        result: Buffer.from(payload, 'base64').toString('utf8'),
        shouldReEncrypt: false,
      };
    },
  };
}

export interface TideHandHarnessOptions {
  /** Initial declarative fake model turns. Defaults to replying `'ok'`. */
  modelSteps?: FakeModelStep[];
  /** Custom imperative model execute function (takes precedence over `modelSteps`). */
  execute?: Models['execute'];
  /** Optional remote server options (e.g. local loopback relay URL). */
  remoteOptions?: CoreHostRemoteOptions;
  /** Optional pre-existing data directory (e.g. upgraded legacy SQLite fixture). */
  dataDir?: string;
  /** Extra model handlers merged onto the stubbed `Models` object. */
  modelHandlers?: Models['handlers'];
}

export interface TideHandHarness {
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly host: CoreHost;
  readonly model: FakeModelScript;
  readonly changes: Array<HostChangeDetail | undefined>;
  readonly navigations: string[];
  /** Raw `host.invoke` returning the `{ ok, value | error }` envelope. */
  invoke<T = unknown>(action: string, input?: Data): Promise<HostResponse<T>>;
  /** Asserts `ok === true` and returns the unwrapped response value. */
  invokeOk<T = unknown>(action: string, input?: Data): Promise<T>;
  /** Polls `runs.get` until the run reaches a terminal status. */
  waitRun(runId: string, timeoutMs?: number): Promise<Run>;
  /** Generic short-interval poller for asynchronous host state transitions. */
  waitFor<T>(
    predicate: () => T | undefined | null | false | Promise<T | undefined | null | false>,
    timeoutMs?: number,
  ): Promise<T>;
  /** Replaces the active model execution handler for subsequent runs. */
  setModel(execute: Models['execute']): void;
  /** Cleanly shuts down and re-boots a fresh `CoreHost` against the exact same SQLite directory. */
  reopen(options?: { cold?: boolean }): Promise<CoreHost>;
  /** Idempotent teardown (also registered automatically on `t.after`). */
  cleanup(): Promise<void>;
}

/**
 * Boots the real platform-agnostic TideHand `CoreHost` composition root with
 * real SQLite (`openWorkspace`), real `createDomains`, real `UnifiedInbox`,
 * real `RemoteGateway`, and a deterministic zero-network fake model.
 */
export function createTideHandHarness(t: TestContext, options: TideHandHarnessOptions = {}): TideHandHarness {
  const ownsDataDir = !options.dataDir;
  const tempRoot = ownsDataDir ? mkdtempSync(join(tmpdir(), 'tidehand-harness-')) : undefined;
  const dataDir = options.dataDir ?? join(tempRoot!, 'data');
  const workspaceDir = tempRoot ? join(tempRoot, 'workspace') : mkdtempSync(join(tmpdir(), 'tidehand-harness-ws-'));
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const savedEnv = new Map<string, string | undefined>();
  for (const key of POLLUTANT_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }

  const secretBackend = createMemorySecretBackend();
  const model = createFakeModelScript(options.modelSteps ?? [{ text: 'ok' }]);
  let activeExecute: Models['execute'] = options.execute ?? model.execute;

  const changes: Array<HostChangeDetail | undefined> = [];
  const navigations: string[] = [];

  function bootHost(cold = false): CoreHost {
    const instance = createCoreHost(
      dataDir,
      {
        domains: createDomains,
        models: () => ({
          handlers: {
            'models.list': () => [],
            ...(options.modelHandlers ?? {}),
          },
          execute: (execution) =>
            execution.run.request.trigger === 'session_title'
              ? Promise.resolve({ text: '{"title":"Test conversation"}' })
              : activeExecute(execution),
        }),
        platform: {
          secretBackend,
          settingsHooks: {
            revealData: () => {},
            openLoginItemsSettings: () => {},
          },
        },
        remoteOptions: {
          lanHost: '127.0.0.1',
          lanPort: 0,
          advertiseMdns: false,
          ...(options.remoteOptions ?? {}),
        },
      },
      (detail) => {
        changes.push(detail);
      },
      (path) => {
        navigations.push(path);
      },
    );
    instance.resume(cold);
    return instance;
  }

  let currentHost: CoreHost | undefined;
  let cleanedUp = false;

  async function cleanup(): Promise<void> {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      await currentHost?.shutdown();
    } finally {
      for (const [key, val] of savedEnv.entries()) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      } else {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    }
  }

  // Register teardown before booting so env and temp dirs are always restored if bootHost throws.
  t.after(async () => {
    await cleanup();
  });

  currentHost = bootHost();

  async function waitFor<T>(
    predicate: () => T | undefined | null | false | Promise<T | undefined | null | false>,
    timeoutMs = 10_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await predicate();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const finalValue = await predicate();
    assert.ok(finalValue, `Timed out after ${timeoutMs}ms waiting for harness predicate`);
    return finalValue;
  }

  async function invoke<T = unknown>(action: string, input: Data = {}): Promise<HostResponse<T>> {
    assert.ok(currentHost, 'CoreHost is not booted');
    return (await currentHost.invoke(action, input)) as HostResponse<T>;
  }

  async function invokeOk<T = unknown>(action: string, input: Data = {}): Promise<T> {
    const res = await invoke<T>(action, input);
    assert.equal(res.ok, true, `${action} failed: ${JSON.stringify(res)}`);
    return res.value as T;
  }

  async function waitRun(runId: string, timeoutMs = 10_000): Promise<Run> {
    return waitFor(async () => {
      const run = await invokeOk<Run>('runs.get', { runId });
      if (['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(run.status)) {
        return run;
      }
      return undefined;
    }, timeoutMs);
  }

  async function reopen(reopenOptions?: { cold?: boolean }): Promise<CoreHost> {
    await currentHost?.shutdown();
    currentHost = bootHost(reopenOptions?.cold ?? false);
    return currentHost;
  }

  return {
    dataDir,
    workspaceDir,
    get host() {
      assert.ok(currentHost, 'CoreHost is not booted');
      return currentHost;
    },
    model,
    changes,
    navigations,
    invoke,
    invokeOk,
    waitRun,
    waitFor,
    setModel(execute: Models['execute']) {
      activeExecute = execute;
    },
    reopen,
    cleanup,
  };
}
