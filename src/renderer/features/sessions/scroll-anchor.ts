import { createEffect, onCleanup } from 'solid-js';

type Anchor = { key: string; offset: number };
function key(row: HTMLElement) {
  return JSON.stringify([
    row.closest('.sessions-zone')?.getAttribute('aria-label'),
    row.closest<HTMLElement>('[data-session-group]')?.dataset.sessionGroup,
    row.dataset.sessionKind,
    row.dataset.sessionId,
  ]);
}

/** Follow the same visible row across updates without moving a user who is at the top. */
export function sessionScrollAnchor(scope: () => string) {
  let list: HTMLElement | undefined,
    anchors: Anchor[] = [];
  let observer: MutationObserver | undefined;
  createEffect(scope, () => {
    anchors = [];
    if (list) list.scrollTop = 0;
  });
  onCleanup(() => observer?.disconnect());
  return (node: HTMLElement) => {
    list = node;
    const rows = () => Array.from(node.querySelectorAll<HTMLElement>('[data-session-id]'));
    function remember() {
      anchors = [];
      if (!node.scrollTop) return;
      const all = rows(),
        top = node.getBoundingClientRect().top;
      const first = all.findIndex((row) => row.getBoundingClientRect().bottom > top);
      if (first < 0) return;
      for (const row of [all[first], all[first + 1], all[first - 1]])
        if (row) anchors.push({ key: key(row), offset: row.getBoundingClientRect().top - top });
    }
    node.addEventListener('scroll', remember, { passive: true });
    observer = new MutationObserver(() => {
      if (!anchors.length) return;
      const all = rows();
      for (const anchor of anchors) {
        const current = all.find((row) => key(row) === anchor.key);
        if (!current) continue;
        const drift = current.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset;
        if (Math.abs(drift) > 0.5) node.scrollTop += drift;
        break;
      }
    });
    observer.observe(node, { childList: true, subtree: true });
  };
}
