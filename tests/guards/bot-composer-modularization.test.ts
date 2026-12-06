import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');

test('BotPage and BotComposer share deduplicated fileToBase64 helper and extracted subcomponents', () => {
  const composerSrc = readFileSync(resolve(ROOT, 'src/renderer/features/bots/BotComposer.tsx'), 'utf8');
  const pageSrc = readFileSync(resolve(ROOT, 'src/renderer/features/bots/BotPage.tsx'), 'utf8');

  assert.match(composerSrc, /import \{ fileToBase64 \} from '\.\/file-helpers'/);
  assert.match(pageSrc, /import \{ fileToBase64 \} from '\.\/file-helpers'/);
  assert.doesNotMatch(composerSrc, /function fileToBase64\(/);
  assert.doesNotMatch(pageSrc, /function fileToBase64\(/);

  assert.match(composerSrc, /import \{[^}]*\bComposerQueueCollar\b[^}]*\} from '\.\/composer\/ComposerQueueCollar'/);
  assert.match(composerSrc, /QueuedEditModal/);
  assert.match(composerSrc, /ComposerHelpModal/);
  assert.match(composerSrc, /CollapsedPasteModal/);
  assert.match(pageSrc, /import \{ BotDelegationsStrip \} from '\.\/page\/BotDelegationsStrip'/);
  assert.match(pageSrc, /import \{ BotFindBar \} from '\.\/page\/BotFindBar'/);
});
