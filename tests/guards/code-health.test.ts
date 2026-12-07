import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  analyzeSourceFile,
  compareAgainstBaseline,
  countSourceLines,
  DEFAULT_BASELINE_PATH,
  HARD_LINE_CEILING,
  MONOLITH_LINE_THRESHOLD,
  REPO_ROOT,
  scanRepository,
} from '../../scripts/check-code-health.mjs';

describe('check-code-health mechanical anti-regression gate', () => {
  it('counts physical lines consistently with and without trailing newline', () => {
    assert.equal(countSourceLines(''), 0);
    assert.equal(countSourceLines('const a = 1;'), 1);
    assert.equal(countSourceLines('const a = 1;\n'), 1);
    assert.equal(countSourceLines('a\nb\nc\n'), 3);
    assert.equal(countSourceLines('a\r\nb\r\nc'), 3);
  });

  it('detects all five forbidden cross-layer import boundaries across static, export, dynamic, require, and type-import syntaxes', () => {
    const rendererBad = analyzeSourceFile(
      'src/renderer/features/demo/Demo.tsx',
      "import { secret } from '../../../main/domains/bots';\nexport const x = 1;\n",
    );
    assert.equal(rendererBad.crossLayerViolations.length, 1);
    assert.match(rendererBad.crossLayerViolations[0]!.target, /^src\/main\//);

    const sharedBad = analyzeSourceFile('src/shared/demo.ts', "export { foo } from '../renderer/app/host';\n");
    assert.equal(sharedBad.crossLayerViolations.length, 1);

    const pkgBad = analyzeSourceFile(
      'packages/i18n/src/bad.ts',
      'const m = import(`../../../src/main/core/host`);\nexport { m };\n',
    );
    assert.equal(pkgBad.crossLayerViolations.length, 1);

    const serviceBad = analyzeSourceFile(
      'services/relay-cf/src/bad.ts',
      "type HostRef = import('../../../src/main/core/host').Host;\nexport type R = HostRef;\n",
    );
    assert.equal(serviceBad.crossLayerViolations.length, 1);

    const mobileReqBad = analyzeSourceFile(
      'apps/mobile/src/features/bots/bad.ts',
      [
        "const a = require('../../../../../src/main/core/host');",
        "import b = require('../../../../../src/renderer/app/host');",
        'export { a, b };',
      ].join('\n'),
    );
    assert.equal(mobileReqBad.crossLayerViolations.length, 2);

    const validShared = analyzeSourceFile(
      'src/renderer/features/demo/Demo.tsx',
      "import { HostError } from '../../../shared/host';\nexport { HostError };\n",
    );
    assert.equal(validShared.crossLayerViolations.length, 0);
  });

  it('flags undocumented bare empty catch blocks (including semicolon-only) while permitting commented no-op catches', () => {
    const sample = [
      'export function run(fn: () => void) {',
      '  try { fn(); } catch {}',
      '  try { fn(); } catch (err) {   }',
      '  try { fn(); } catch { ; }',
      '  try { fn(); } catch { /* best-effort cleanup */ }',
      '  try { fn(); } catch {',
      '    // Intentionally ignored when socket is already closed.',
      '  }',
      '  try { fn(); } catch (err) { console.error(err); }',
      '}',
    ].join('\n');

    const res = analyzeSourceFile('src/main/demo.ts', sample);
    assert.deepEqual(res.emptyCatchLines, [2, 3, 4]);
  });

  it('enforces monolith ratchet, hard line ceiling, empty-catch ratchet, and surfaces tightening tips', () => {
    const baseline = {
      schemaVersion: 1,
      monolithThreshold: MONOLITH_LINE_THRESHOLD,
      hardLineCeiling: HARD_LINE_CEILING,
      oversizedFiles: {
        'src/main/existing.ts': 1400,
        'src/main/shrank.ts': 1350,
      },
      emptyCatches: {
        'src/main/legacy.ts': 2,
      },
    };

    const current = {
      schemaVersion: 1,
      monolithThreshold: MONOLITH_LINE_THRESHOLD,
      hardLineCeiling: HARD_LINE_CEILING,
      oversizedFiles: {
        'src/main/existing.ts': 1405, // grew beyond baseline
        'src/main/new-monolith.ts': 1250, // new file > 1200
        'src/main/huge.ts': HARD_LINE_CEILING + 1, // exceeds hard ceiling
      },
      emptyCatches: {
        'src/main/legacy.ts': 1, // improved!
        'src/main/new-silent.ts': 1, // regressed!
      },
    };

    const { violations, improvements } = compareAgainstBaseline(current, baseline, []);
    assert.ok(violations.some((v) => v.includes('[monolithRatchet]') && v.includes('src/main/existing.ts')));
    assert.ok(violations.some((v) => v.includes('[monolithRatchet]') && v.includes('src/main/new-monolith.ts')));
    assert.ok(violations.some((v) => v.includes('[hardLineCeiling]') && v.includes('src/main/huge.ts')));
    assert.ok(violations.some((v) => v.includes('[emptyCatch]') && v.includes('src/main/new-silent.ts')));
    assert.equal(violations.length, 4);
    assert.ok(improvements.some((i) => i.includes('src/main/shrank.ts')));
    assert.ok(improvements.some((i) => i.includes('src/main/legacy.ts')));
  });

  it('enforces raw string store table ratchet under src/main/ while permitting STORE_TABLES constants', () => {
    const sample = [
      "import { STORE_TABLES } from '../../shared/store-tables';",
      'export function run(store: any) {',
      "  store.get('bots', 'b1');",
      "  deps.store.list('flows');",
      '  store.get(STORE_TABLES.bots, "b1");',
      '}',
    ].join('\n');
    const res = analyzeSourceFile('src/main/domains/sample.ts', sample);
    assert.deepEqual(res.rawStoreTableLines, [3, 4]);

    const { violations, improvements } = compareAgainstBaseline(
      {
        schemaVersion: 1,
        monolithThreshold: MONOLITH_LINE_THRESHOLD,
        hardLineCeiling: HARD_LINE_CEILING,
        oversizedFiles: {},
        emptyCatches: {},
        rawStoreTableCalls: {
          'src/main/domains/new-file.ts': 1,
          'src/main/domains/migrated.ts': 1,
        },
      },
      {
        schemaVersion: 1,
        monolithThreshold: MONOLITH_LINE_THRESHOLD,
        hardLineCeiling: HARD_LINE_CEILING,
        oversizedFiles: {},
        emptyCatches: {},
        rawStoreTableCalls: {
          'src/main/domains/migrated.ts': 3,
        },
      },
      [],
    );
    assert.equal(violations.length, 1);
    assert.match(violations[0]!, /\[rawStoreTable\].*src\/main\/domains\/new-file\.ts/);
    assert.ok(improvements.some((item) => item.includes('src/main/domains/migrated.ts')));
  });

  it('verifies CoreHostActionSchemaMap covers >=100 typed actions with concrete DTO outputs', () => {
    const contractsSrc = readFileSync(
      `${REPO_ROOT}/packages/remote-protocol/src/core-host-action-contracts.ts`,
      'utf8',
    );
    const mapBlock = contractsSrc.match(/export interface CoreHostActionSchemaMap\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const entries = mapBlock.match(/^\s*'[a-z][a-zA-Z0-9.]+'\s*:/gm) ?? [];
    const untypedOutputs = mapBlock.match(/output:\s*Record<string,\s*unknown>/g) ?? [];
    assert.ok(entries.length >= 100, `Expected >=100 typed actions in CoreHostActionSchemaMap, got ${entries.length}`);
    assert.equal(untypedOutputs.length, 0, 'CoreHostActionSchemaMap outputs must use concrete DTOs');
  });

  it('passes cleanly on the current TideHand repository with zero cross-layer violations', () => {
    const { crossLayerViolations, snapshot } = scanRepository(REPO_ROOT);
    assert.deepEqual(crossLayerViolations, []);
    const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
    const { violations } = compareAgainstBaseline(snapshot, baseline, crossLayerViolations);
    assert.deepEqual(violations, []);
  });
});
