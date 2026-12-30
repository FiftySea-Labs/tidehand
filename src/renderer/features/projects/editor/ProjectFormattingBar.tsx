import { createSignal, onCleanup, onSettled, Show, type ParentProps } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';

export function ProjectFormattingBar(props: ParentProps) {
  const { t } = usePreferences();
  const [overflow, setOverflow] = createSignal(false);
  const [start, setStart] = createSignal(true);
  const [end, setEnd] = createSignal(true);
  let strip!: HTMLDivElement;
  const measure = () => {
    const last = strip.scrollWidth - strip.clientWidth;
    setOverflow(last > 2);
    setStart(strip.scrollLeft <= 1);
    setEnd(strip.scrollLeft >= last - 1);
  };
  let observer: ResizeObserver | undefined;
  onSettled(() => {
    observer = new ResizeObserver(measure);
    observer.observe(strip);
    measure();
  });
  onCleanup(() => observer?.disconnect());
  const shift = (direction: number) =>
    strip.scrollBy({ left: direction * Math.max(90, strip.clientWidth - 50), behavior: 'instant' });
  return (
    <div class="project-md-format" role="toolbar" aria-label={t('desktop.projects.editorToolbar')}>
      <Show when={overflow()}>
        <button
          type="button"
          class="project-md-tool-btn"
          disabled={start()}
          title={t('desktop.projects.prevTools')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => shift(-1)}
        >
          <Icon name="back" size="xs" />
        </button>
      </Show>
      <div class="project-md-toolbar" ref={strip} onScroll={measure}>
        {props.children}
      </div>
      <Show when={overflow()}>
        <button
          type="button"
          class="project-md-tool-btn"
          disabled={end()}
          title={t('desktop.projects.nextTools')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => shift(1)}
        >
          <Icon name="next" size="xs" />
        </button>
      </Show>
    </div>
  );
}
