import assert from 'node:assert/strict';
import test from 'node:test';
import { executeMobileProjectEntryDialog } from './projectEntrySubmit';

test('new entries respect an explicit folder, root, default and dedicated template paths', async () => {
  for (const [targetDir, templateDir, expected] of [
    ['North/This week', undefined, 'North/This week'],
    ['', undefined, ''],
    [undefined, undefined, 'South'],
    ['North', 'Journal', 'Journal'],
  ] as const) {
    const result = await executeMobileProjectEntryDialog({
      projectId: 'p',
      relDir: 'South',
      dialog: {
        mode: 'create',
        kind: 'md',
        value: 'Notes.md',
        targetDir,
        templateDir,
        templateId: templateDir ? 'daily' : undefined,
      },
      createProjectEntry: async (input) => {
        assert.equal(input.parentRelDir, expected);
        assert.equal(input.name, 'Notes.md');
        return { kind: 'file', relPath: [expected, input.name].filter(Boolean).join('/') };
      },
      renameProjectEntry: async () => assert.fail(),
      moveProjectEntry: async () => assert.fail(),
    });
    assert.equal(result?.createdRelPath, [expected, 'Notes.md'].filter(Boolean).join('/'));
  }
});
