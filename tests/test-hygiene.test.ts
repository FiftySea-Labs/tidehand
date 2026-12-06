import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeTestFileContent,
  compareAgainstBaseline,
  isBatchNamedTestFile,
  isGuardExemptPath,
} from '../scripts/check-test-hygiene.mjs';

test('detects static repo source reads while ignoring temp-dir reads and comments', () => {
  const sample = `
    import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    // readFileSync('src/renderer/app/App.tsx', 'utf8') — commented out, must be ignored
    const appCode = readFileSync('src/renderer/app/App.tsx', 'utf8');
    const cssCode = fs.readFileSync(resolve(repoRoot, 'src/renderer/app/app.css'), 'utf8');
    const tempOut = readFileSync(join(tmpDir, 'output.json'), 'utf8');
  `;

  const result = analyzeTestFileContent('tests/example-ui.test.ts', sample);
  assert.equal(result.sourceReads, 2);
  assert.deepEqual(result.sourceReadLines, [5, 6]);
});

test('exempts tests/guards/ from static source-read counting', () => {
  assert.equal(isGuardExemptPath('tests/guards/shell-layout.test.ts'), true);
  assert.equal(isGuardExemptPath('tests/shell-layout.test.ts'), false);

  const sample = `const src = readFileSync('src/renderer/app/App.tsx', 'utf8');`;
  const guardResult = analyzeTestFileContent('tests/guards/shell-layout.test.ts', sample);
  assert.equal(guardResult.sourceReads, 0);
});

test('detects unannotated >=100ms real waits while allowing annotated waits, short waits, and deadline aborts', () => {
  const sample = `
    await new Promise((r) => setTimeout(r, 250));
    await sleep(500);
    // real-wait: exercises debounce window
    await sleep(300);
    await delay(150); // real-wait: socket close grace
    await new Promise((r) => setTimeout(r, 25));
    const timer = setTimeout(() => controller.abort(), 5000);
    const guard = setTimeout(() => reject(new Error('timeout')), 3000);
  `;

  const result = analyzeTestFileContent('src/main/domains/example.test.ts', sample);
  assert.equal(result.realWaits, 2);
  assert.deepEqual(result.realWaitLines, [2, 3]);
});

test('detects temporary iteration-batch test filenames while allowing domain and journey names', () => {
  assert.equal(isBatchNamedTestFile('src/main/domains/bot-conversation-p0.test.ts'), true);
  assert.equal(isBatchNamedTestFile('tests/stability-governance-batch2.test.ts'), true);
  assert.equal(isBatchNamedTestFile('apps/mobile/src/mobile-wave3.test.ts'), true);
  assert.equal(isBatchNamedTestFile('src/main/skills/phase0-architecture-fixes.test.ts'), true);
  assert.equal(isBatchNamedTestFile('tests/cr-t106-remediation.test.ts'), true);

  assert.equal(isBatchNamedTestFile('src/main/tools/approval-pipeline.test.ts'), false);
  assert.equal(isBatchNamedTestFile('tests/journeys/gp02-tool-approval.test.ts'), false);
  assert.equal(isBatchNamedTestFile('tests/test-hygiene.test.ts'), false);
});

test('baseline ratchet blocks increases and new batch-named files while reporting reductions', () => {
  const baseline = {
    schemaVersion: 1,
    files: {
      'tests/legacy.test.ts': { sourceReads: 2, realWaits: 1 },
    },
    batchNamedFiles: ['tests/legacy-p0.test.ts'],
  };

  // Regression: higher count + brand new file + new batch-named file
  const regressed = {
    schemaVersion: 1,
    files: {
      'tests/legacy.test.ts': { sourceReads: 3, realWaits: 1 },
      'tests/new-feature.test.ts': { sourceReads: 1, realWaits: 2 },
    },
    batchNamedFiles: ['tests/legacy-p0.test.ts', 'tests/new-wave4.test.ts'],
  };

  const failed = compareAgainstBaseline(regressed, baseline);
  assert.equal(failed.violations.length, 4);
  assert.ok(failed.violations.some((v) => v.includes('[sourceReads] tests/legacy.test.ts')));
  assert.ok(failed.violations.some((v) => v.includes('[sourceReads] tests/new-feature.test.ts')));
  assert.ok(failed.violations.some((v) => v.includes('[realWaits] tests/new-feature.test.ts')));
  assert.ok(failed.violations.some((v) => v.includes('[batchNamedFiles] tests/new-wave4.test.ts')));

  // Improvement: reduced debt + removed batch-named file passes with improvement notice
  const improved = {
    schemaVersion: 1,
    files: {
      'tests/legacy.test.ts': { sourceReads: 1, realWaits: 0 },
    },
    batchNamedFiles: [],
  };

  const passed = compareAgainstBaseline(improved, baseline);
  assert.equal(passed.violations.length, 0);
  assert.equal(passed.improvements.length, 2);
});
