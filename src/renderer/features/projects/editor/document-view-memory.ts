import type { EditorView } from '@codemirror/view';
import type { DocumentMemory } from '../projectDocumentState';
export function mountDocumentMemory(
  path: string,
  editor: EditorView | undefined,
  props: { memory?: DocumentMemory; scrollToLine?: number; readOnly?: boolean },
) {
  const memory = props.memory;
  if (!editor || !memory) return;
  const outer = editor.dom.closest<HTMLElement>('.project-file-body');
  const fresh = memory.consumeCreation(path);
  const previous = memory.read(path);
  const capture = () => {
    const { anchor, head } = editor.state.selection.main;
    return { anchor, head, scroll: top, innerScroll: editor.scrollDOM.scrollTop };
  };
  const release = memory.track(path, editor, capture);
  const original = editor.state;
  const frame = requestAnimationFrame(() => {
    if (editor.state.doc !== original.doc || props.scrollToLine || editor.hasFocus) return;
    if (fresh && !props.readOnly) {
      editor.dispatch({ selection: { anchor: editor.state.doc.length }, scrollIntoView: true });
      editor.focus();
    } else if (previous) {
      const clamp = (n: number) => Math.max(0, Math.min(n, editor.state.doc.length));
      editor.dispatch({ selection: { anchor: clamp(previous.anchor), head: clamp(previous.head) } });
      editor.scrollDOM.scrollTop = previous.innerScroll;
      if (outer) outer.scrollTop = previous.scroll;
    }
  });
  let top = outer?.scrollTop ?? 0;
  const captureScroll = () => {
    top = outer?.scrollTop ?? 0;
  };
  outer?.addEventListener('scroll', captureScroll);
  return () => {
    cancelAnimationFrame(frame);
    outer?.removeEventListener('scroll', captureScroll);
    release(capture());
  };
}
