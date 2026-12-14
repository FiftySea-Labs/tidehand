import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('RunActivityPanel preserves manual expand/collapse across same-run updates and avoids mount chevron jitter', () => {
  const src = readFileSync(join(mobileRoot, 'src/components/RunActivityPanel.tsx'), 'utf8');

  assert.match(src, /const chevronDeg = useSharedValue\(expanded \? 90 : 0\);/);
  assert.match(src, /const prevRunIdRef = useRef<string \| undefined>\(props\.runId\);/);
  assert.match(src, /if \(prev === props\.runId\) return;/);
  assert.match(src, /if \(prev === undefined\) return;/);
  assert.match(src, /onPress=\{\(\) => setUserOverride\(expanded \? 'collapsed' : 'expanded'\)\}/);
});

test('mobile ChatTurnErrorCard forwards failedRun.runId to RunActivityPanel and classifies MODEL_QUOTA_BELOW_RESERVE', () => {
  const src = readFileSync(join(mobileRoot, 'src/components/ChatTurnErrorCard.tsx'), 'utf8');
  assert.match(src, /<RunActivityPanel[\s\S]*?runId=\{failedRun\.runId\}/);
  assert.match(src, /function isModelConfigErrorCode[\s\S]*?code === 'MODEL_QUOTA_BELOW_RESERVE'/);
});
