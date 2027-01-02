import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import type { HeapSpaceInfo } from 'node:v8';
import { escapeNonAsciiJs, viteAsciiPlugin } from '../../../scripts/vite-ascii-plugin.mjs';
import { buildDiagnosticBundle } from '../diagnostics/bundle';
import { DiagnosticsLogger } from '../diagnostics/logger';
import type { Store } from '../../shared/host';
import {
  applyEarlyV8CodeSpaceFlags,
  sampleV8CodeSpaceStats,
  startV8CodeSpaceMonitor,
  V8_ARM64_CODE_SPACE_LIMIT_BYTES,
  V8_CODE_SPACE_HIGH_PRESSURE_RATIO,
} from './v8-code-space';

describe('V8 code_space guard & CJS pure-ASCII bundle transformer', () => {
  it('escapes non-ASCII strings, templates, identifiers, comments, and /u /v /non-u regexes while preserving exact semantics', () => {
    const source = `
      // 顶部中文注释 — Rocket 🚀 & ellipsis …
      const single = '第一季度营收 — €99';
      const double = "Emoji 😀 pair & line\\nbreak";
      const nestedTpl = \`外层 \${\`内层 中文 \${1 + 2}\`} 尾部 🎯\`;
      const 变量_α = 7;
      /* 多行块注释：测试 → 完成 */
      const rePlain = /[中文😀]/;
      const reUnicode = /^[中文😀]+$/u;
      const reUnicodeSets = /^[\\p{Script=Han}😀]+$/v;
      const divAfterIdent = 变量_α / 2; // 确保除法不被误判为正则
      \uFEFFconst\u00A0rawPlain = String.raw\`中文\\n原样\`;
      const rawSubst = String.raw\`前缀\\n\${1 + 2}\\t🚀中文\`;
      module.exports = { single, double, nestedTpl, val: 变量_α, divAfterIdent, rePlain, reUnicode, reUnicodeSets, rawPlain, rawSubst };
    `;

    const ascii = escapeNonAsciiJs(source, 'test-bundle.cjs');
    assert.equal(/[^\x00-\x7f]/.test(ascii), false, 'Transformed chunk must contain zero bytes >= 0x80');

    const sandbox: { module: { exports: Record<string, unknown> } } = { module: { exports: {} } };
    new vm.Script(ascii, { filename: 'test-bundle.cjs' }).runInNewContext(sandbox);
    const exported = sandbox.module.exports as {
      single: string;
      double: string;
      nestedTpl: string;
      val: number;
      divAfterIdent: number;
      rePlain: RegExp;
      reUnicode: RegExp;
      reUnicodeSets: RegExp;
      rawPlain: string;
      rawSubst: string;
    };

    assert.equal(exported.single, '第一季度营收 — €99');
    assert.equal(exported.double, 'Emoji 😀 pair & line\nbreak');
    assert.equal(exported.nestedTpl, '外层 内层 中文 3 尾部 🎯');
    assert.equal(exported.val, 7);
    assert.equal(exported.divAfterIdent, 3.5);
    assert.equal(exported.rePlain.test('中'), true);
    assert.equal(exported.reUnicode.test('中文😀'), true);
    assert.equal(exported.reUnicode.test('abc'), false);
    assert.equal(exported.reUnicodeSets.test('汉字😀'), true);
    assert.equal(exported.rawPlain, String.raw`中文\n原样`);
    assert.equal(exported.rawSubst, String.raw`前缀\n${3}\t🚀中文`);

    const plugin = viteAsciiPlugin();
    assert.equal(plugin.renderChunk(source, { fileName: 'renderer.js' }), null);
    const cjsRendered = plugin.renderChunk(source, { fileName: 'index.cjs' });
    assert.ok(cjsRendered && typeof cjsRendered.code === 'string');
    assert.equal(/[^\x00-\x7f]/.test(cjsRendered.code), false);
  });

  it('merges --flush-baseline-code into early Electron --js-flags without clobbering existing flags or --jitless', () => {
    const switches = new Map<string, string>();
    const makeMockApp = () => ({
      commandLine: {
        hasSwitch: (name: string) => switches.has(name),
        getSwitchValue: (name: string) => switches.get(name) ?? '',
        appendSwitch: (name: string, value = '') => {
          switches.set(name, value);
        },
      },
    });

    // 1. Fresh command line adds --flush-baseline-code
    const freshRes = applyEarlyV8CodeSpaceFlags(makeMockApp(), ['electron']);
    assert.deepEqual(freshRes, { applied: true, jsFlags: '--flush-baseline-code' });
    assert.equal(switches.get('js-flags'), '--flush-baseline-code');

    // 2. Idempotent when already applied
    const secondRes = applyEarlyV8CodeSpaceFlags(makeMockApp(), ['electron']);
    assert.deepEqual(secondRes, { applied: false, jsFlags: '--flush-baseline-code' });

    // 3. Merges cleanly with caller-provided --js-flags
    switches.set('js-flags', '--max-old-space-size=4096 --expose-gc');
    const mergedRes = applyEarlyV8CodeSpaceFlags(makeMockApp(), ['electron']);
    assert.deepEqual(mergedRes, {
      applied: true,
      jsFlags: '--max-old-space-size=4096 --expose-gc --flush-baseline-code',
    });
    assert.equal(switches.get('js-flags'), '--max-old-space-size=4096 --expose-gc --flush-baseline-code');

    // 4. Respects --jitless and --no-flush-baseline-code without mutating
    switches.set('js-flags', '--jitless');
    assert.equal(applyEarlyV8CodeSpaceFlags(makeMockApp(), ['electron']).applied, false);
    assert.equal(switches.get('js-flags'), '--jitless');

    switches.clear();
    const argvRes = applyEarlyV8CodeSpaceFlags(makeMockApp(), ['electron', '--js-flags=--max-semi-space-size=64']);
    assert.deepEqual(argvRes, {
      applied: true,
      jsFlags: '--max-semi-space-size=64 --flush-baseline-code',
    });
  });

  it('computes V8 code_space & code_large_object_space stats, 55% pressure threshold, monitor hysteresis, and diagnostic bundle fields', () => {
    assert.equal(V8_CODE_SPACE_HIGH_PRESSURE_RATIO, 0.55);

    // Live V8 sample sanity check
    const live = sampleV8CodeSpaceStats();
    assert.ok(live.capacityBytes > 0);
    assert.ok(live.usedBytes >= 0 && live.usedBytes <= live.capacityBytes);
    assert.equal(typeof live.usageRatio, 'number');
    assert.equal(typeof live.highPressure, 'boolean');

    // Controlled synthetic heap spaces
    const mkSpace = (name: string, used: number, size: number): HeapSpaceInfo => ({
      space_name: name,
      space_size: size,
      space_used_size: used,
      space_available_size: Math.max(0, size - used),
      physical_space_size: size,
    });

    // Realistic tight-committed V8 pages on ARM64 (24 MiB used out of 25 MiB committed pages,
    // >16 MiB minWarnUsedBytes, but well under the 256 MiB ARM64 executable code range ceiling):
    // must NOT false-trigger highPressure!
    const arm64TightCommitted = sampleV8CodeSpaceStats(
      () => [
        mkSpace('code_space', 22 * 1024 * 1024, 23 * 1024 * 1024),
        mkSpace('code_large_object_space', 2 * 1024 * 1024, 2 * 1024 * 1024),
      ],
      { arch: 'arm64' },
    );
    assert.equal(arm64TightCommitted.usedBytes, 24 * 1024 * 1024);
    assert.equal(arm64TightCommitted.committedBytes, 25 * 1024 * 1024);
    assert.equal(arm64TightCommitted.capacityBytes, V8_ARM64_CODE_SPACE_LIMIT_BYTES);
    assert.equal(arm64TightCommitted.usageRatio, 0.0938);
    assert.equal(arm64TightCommitted.highPressure, false);

    const low = sampleV8CodeSpaceStats(
      () => [
        mkSpace('code_space', 40 * 1024 * 1024, 100 * 1024 * 1024),
        mkSpace('code_large_object_space', 10 * 1024 * 1024, 0),
      ],
      { codeSpaceLimitBytes: 110 * 1024 * 1024 },
    );
    // used = 50 MiB, limit = 110 MiB -> 0.4545 < 0.55
    assert.equal(low.usedBytes, 50 * 1024 * 1024);
    assert.equal(low.highPressure, false);

    const exactBoundary = sampleV8CodeSpaceStats(
      () => [
        mkSpace('code_space', 50 * 1024 * 1024, 90 * 1024 * 1024),
        mkSpace('code_large_object_space', 5 * 1024 * 1024, 10 * 1024 * 1024),
      ],
      { codeSpaceLimitBytes: 100 * 1024 * 1024 },
    );
    assert.equal(exactBoundary.usedBytes, 55 * 1024 * 1024);
    assert.equal(exactBoundary.committedBytes, 100 * 1024 * 1024);
    assert.equal(exactBoundary.capacityBytes, 100 * 1024 * 1024);
    assert.equal(exactBoundary.usageRatio, 0.55);
    assert.equal(exactBoundary.highPressure, true);

    // Monitor logs once per high-pressure excursion and resets once pressure drops below 55%.
    const warnings: Array<Record<string, unknown> | undefined> = [];
    let currentStats = low;
    const monitor = startV8CodeSpaceMonitor(
      {
        warn: (_msg, data) => {
          warnings.push(data);
        },
      },
      {
        intervalMs: 60_000,
        minWarnUsedBytes: 16 * 1024 * 1024,
        sample: () => currentStats,
      },
    );
    try {
      assert.equal(warnings.length, 0);
      currentStats = exactBoundary;
      monitor.checkNow();
      monitor.checkNow();
      assert.equal(warnings.length, 1);
      currentStats = low;
      monitor.checkNow();
      currentStats = exactBoundary;
      monitor.checkNow();
      assert.equal(warnings.length, 2);
    } finally {
      monitor.stop();
    }

    // Diagnostic bundle surfaces runtime.v8CodeSpace inside system-summary.json.
    const emptyStore: Store = {
      get: () => undefined,
      list: () => [],
      put: <T>(_t: string, item: T) => item,
      remove: () => {},
      transaction: (fn) => fn(),
    };
    const bundle = buildDiagnosticBundle(
      {
        store: emptyStore,
        logger: new DiagnosticsLogger({ level: 'info', devMirror: false }),
        appVersion: '0.1.48',
        isPackaged: true,
        rosettaTranslated: false,
        crashDumps: [],
        v8CodeSpace: exactBoundary,
      },
      { mode: 'standard' },
    );
    const sysEntry = bundle.entries.find((e) => e.path === 'system-summary.json');
    assert.ok(sysEntry?.previewText);
    const parsedSys = JSON.parse(sysEntry.previewText) as { runtime?: { v8CodeSpace?: typeof exactBoundary } };
    assert.deepEqual(parsedSys.runtime?.v8CodeSpace, exactBoundary);
  });

  it('verifies any built out/main/*.cjs and out/server/*.cjs artifacts on disk are pure 7-bit ASCII and parse cleanly', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    for (const rel of [
      'out/main/index.cjs',
      'out/main/spreadsheet-worker.cjs',
      'out/server/cli.cjs',
      'out/server/spreadsheet-worker.cjs',
    ]) {
      const fullPath = resolve(repoRoot, rel);
      if (!existsSync(fullPath)) continue;
      const rawBuf = readFileSync(fullPath);
      const firstNonAsciiIdx = rawBuf.findIndex((byte) => byte >= 0x80);
      assert.equal(firstNonAsciiIdx, -1, `Expected 0 bytes >= 0x80 in ${rel}, found one at byte ${firstNonAsciiIdx}`);
      const text = rawBuf.toString('utf8');
      assert.doesNotThrow(() => new vm.Script(text, { filename: rel }));
    }
  });
});
