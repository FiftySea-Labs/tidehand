import { selectionTable } from '../../src/renderer/features/projects/editor/ProjectSelectionActions';
import { describe, expect, it } from 'vitest';
import { createRoot, flush } from 'solid-js';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { tabsToClose, useProjectTabs } from '../../src/renderer/features/projects/useProjectTabs';
import { createDocumentMemory, tabLabel } from '../../src/renderer/features/projects/projectDocumentState';
import { createSlashCommandCompletionSource } from '../../src/renderer/features/projects/editor/slashCommandExtension';
import { projectSnippet } from '@tidehand/composer-kit';

const file = (relPath: string) => ({ kind: 'file' as const, relPath });
describe('Project editing continuity', () => {
  it('closes the right side in one change, restores the active item first and ignores retired targets', () => {
    const { tabs, dispose } = createRoot((dispose) => ({ tabs: useProjectTabs(), dispose }));
    for (const p of ['one.md', 'two.md', 'three.md', 'four.md', 'three.md']) {
      tabs.recordSelection(file(p));
      flush();
    }
    tabs.setSecondarySelection(file('four.md'));
    flush();
    const right = tabsToClose(tabs.tabs(), 'two.md', 'right');
    expect(tabs.closeMany(right, 'three.md')).toEqual(file('two.md'));
    flush();
    expect(tabs.tabs()).toEqual([file('one.md'), file('two.md')]);
    expect(tabs.closed()).toEqual([file('three.md'), file('four.md')]);
    expect(tabs.secondarySelection()).toBeUndefined();
    expect(tabsToClose(tabs.tabs(), 'four.md', 'others')).toEqual([]);
    tabs.closeMany(tabsToClose(tabs.tabs(), 'one.md', 'all'), 'two.md');
    flush();
    expect(tabs.tabs()).toEqual([]);
    expect(tabs.closed()[0]).toEqual(file('two.md'));
    dispose();
  });

  it('moves only path segments, including the secondary pane, closed entries and history', () => {
    const { tabs, dispose } = createRoot((dispose) => ({ tabs: useProjectTabs(), dispose }));
    for (const p of ['a/one.md', 'ab/two.md', 'a/three.md']) {
      tabs.recordSelection(file(p));
      flush();
    }
    tabs.setSecondarySelection(file('a/one.md'));
    flush();
    tabs.closeTab('a/three.md');
    flush();
    tabs.move('a', 'new', 'dir');
    flush();
    expect(tabs.tabs()).toEqual([file('new/one.md'), file('ab/two.md')]);
    expect(tabs.secondarySelection()).toEqual(file('new/one.md'));
    expect(tabs.closed()).toEqual([file('new/three.md')]);
    expect(tabs.stepBack()).toEqual(file('ab/two.md'));
    flush();
    expect(tabs.stepBack()).toEqual(file('new/one.md'));
    flush();
    expect(tabs.stepForward()).toEqual(file('ab/two.md'));
    dispose();
  });
  it('keeps a recent revisit and secondary file, evicts the least recent and reopens it', () => {
    const { t, dispose } = createRoot((dispose) => ({ t: useProjectTabs(), dispose }));
    for (let i = 1; i <= 12; i++) {
      t.recordSelection(file(i + '.md'));
      flush();
    }
    flush();
    t.setSecondarySelection(file('2.md'));
    flush();
    t.recordSelection(file('1.md'));
    flush();
    t.recordSelection(file('13.md'));
    flush();
    expect(t.tabs()).toHaveLength(12);
    expect(t.closed()).toEqual([file('3.md')]);
    expect(t.recentEntries().slice(0, 2)).toEqual([file('13.md'), file('1.md')]);
    t.recordSelection(t.closed()[0]);
    flush();
    expect(t.closed()).toEqual([file('4.md')]);
    dispose();
  });
  it('protects a pinned tab and forgets trashed descendants without matching adjacent folders', () => {
    const { t, dispose } = createRoot((dispose) => ({ t: useProjectTabs(), dispose }));
    t.setPinned(['a/1.md']);
    for (const name of ['a/1.md', 'a/2.md', 'ab/3.md', ...Array.from({ length: 10 }, (_, i) => i + '.md')]) {
      t.recordSelection(file(name));
      flush();
    }
    expect(t.closed()).toEqual([file('a/2.md')]);
    t.setSecondarySelection(file('a/1.md'));
    flush();
    t.remove('a');
    flush();
    expect(t.secondarySelection()).toBeUndefined();
    expect(t.closed()).toEqual([]);
    expect(t.tabs()[0]).toEqual(file('ab/3.md'));
    expect(t.recentEntries().some((entry) => entry.relPath.startsWith('a/'))).toBe(false);
    dispose();
  });

  it('keeps line order, escapes pipes, pads short rows and preserves a trailing newline', () => {
    expect(selectionTable('Name\tStatus\nA|B\tReady\nC\n')).toEqual(
      '| Name | Status |\n| --- | --- |\n| A\\|B | Ready |\n| C |  |\n',
    );
    expect(selectionTable('Name\nA\\|B')).toEqual('| Name |\n| --- |\n| A\\|B |');
    expect(selectionTable('Name\n')).toBeUndefined();
    expect(selectionTable('\nDatum')).toBeUndefined();
  });

  it('adds only enough path information to distinguish colliding names', () => {
    const entries = ['East/Now/Report.md', 'South/Now/Report.md', 'East/Past/Report.md', 'Intro.md'].map(file);
    expect(entries.map((e) => tabLabel(e, entries))).toEqual([
      'Report · East/Now',
      'Report · South/Now',
      'Report · Past',
      'Intro',
    ]);
  });
  it('remaps scroll and selection by segment and clears scoped snippets on reset', () => {
    const memory = createDocumentMemory();
    memory.markCreated('Work/A.md');
    expect(memory.consumeCreation('Work/A.md')).toBe(true);
    expect(memory.consumeCreation('Work/A.md')).toBe(false);
    const location = { head: 10, anchor: 12, scroll: 450, innerScroll: 50 };
    const close = memory.track('Work/A.md');
    memory.move('Work', 'Archive', 'dir');
    close(location);
    expect(memory.read('Archive/A.md')).toEqual(location);
    expect(memory.read('Work/A.md')).toBeUndefined();
    const lateClose = memory.track('Archive/A.md');
    memory.saveSnippet('one');
    memory.saveSnippet('one');
    expect(memory.snippets()).toEqual(['one']);
    memory.reset();
    lateClose(location);
    expect(memory.snippets()).toHaveLength(0);
    expect(memory.read('Archive/A.md')).toBeUndefined();
  });
  it('refreshes slash matches after a pause, with aliases and ordinary paths', () => {
    const source = createSlashCommandCompletionSource({
      getDetail: (id, fallback) => (id === 'meeting' ? '会议纪要' : fallback),
    });
    function query(doc: string) {
      return source(new CompletionContext(EditorState.create({ doc }), doc.length, false));
    }
    expect(query('/')?.validFor).toBeUndefined();
    for (const [text, expected] of [
      ['/todo', '/todo'],
      ['/template', '/template'],
      ['/纪要', '/meeting'],
      ['/zhailu', '/excerpt'],
    ]) {
      expect(query(text)?.options[0]?.label).toEqual(expected);
    }
    expect(query('Work/todo')).toBeNull();
    for (const kind of ['meeting', 'excerpt'] as const) {
      const { text, offset, length } = projectSnippet(kind === 'meeting' ? '## 会议纪要\n\n结论' : '## 摘录\n\n来源');
      expect(text.slice(offset, offset + length)).toBe(kind === 'meeting' ? '结论' : '来源');
      expect(text).not.toContain('${');
    }
  });
});
