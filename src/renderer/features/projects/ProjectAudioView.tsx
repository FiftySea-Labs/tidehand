import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectFileReadResult } from './live-types';

const TIMESTAMP_LINE_RE = /^[-*]\s*\[(\d{1,3}):([0-5]\d)\]\s*(.*)$/;

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function stripFrontmatter(content: string): string {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return content;
  const endMatch = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!endMatch || endMatch.index === undefined) return content;
  return content.slice(3 + endMatch.index + endMatch[0].length).replace(/^\r?\n+/, '');
}

interface TranscriptLine {
  seconds?: number;
  label?: string;
  text: string;
}

function parseTranscriptLines(raw: string): TranscriptLine[] {
  const body = stripFrontmatter(raw);
  const out: TranscriptLine[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = TIMESTAMP_LINE_RE.exec(trimmed);
    if (match) {
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      const seconds = mins * 60 + secs;
      out.push({
        seconds,
        label: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
        text: match[3] ?? '',
      });
    } else {
      out.push({ text: trimmed });
    }
  }
  return out;
}

export function ProjectAudioView(props: {
  projectId: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  onMutated: () => void;
}) {
  const { t } = usePreferences();
  const [audioUrl, setAudioUrl] = createSignal<string>();
  const [transcribing, setTranscribing] = createSignal(false);
  let audioEl: HTMLAudioElement | undefined;

  const companionRelPath = createMemo(
    () => props.file.capability.companionNotesRelPath ?? `${props.file.relPath.replace(/\.[^/.]+$/, '')}.notes.md`,
  );

  const notesQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () =>
      props.file.capability.companionNotesRelPath
        ? { projectId: props.projectId, relPath: props.file.capability.companionNotesRelPath }
        : undefined,
    false,
  );

  createEffect(
    () => ({ projectId: props.projectId, relPath: props.file.relPath }),
    ({ projectId, relPath }) => {
      let cancelled = false;
      setAudioUrl(undefined);
      void invoke<{ url?: string }>('previewProtocol.registerProjectFile', { projectId, relPath })
        .then((res) => {
          if (!cancelled && res?.url) setAudioUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) setAudioUrl(undefined);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  async function handleTranscribe() {
    if (transcribing()) return;
    setTranscribing(true);
    try {
      const res = await invoke<{ companionNotesRelPath: string; segmentCount: number }>(
        'projects.files.transcribeAudio',
        {
          projectId: props.projectId,
          relPath: props.file.relPath,
          language: 'auto',
        },
      );
      toast.success(
        t('desktop.projects.transcribeAudioDone', {
          count: res.segmentCount,
          file: res.companionNotesRelPath.split('/').pop() ?? res.companionNotesRelPath,
        }),
      );
      props.onMutated();
      notesQuery.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTranscribing(false);
    }
  }

  function seekTo(seconds: number) {
    if (!audioEl) return;
    audioEl.currentTime = seconds;
    void audioEl.play().catch(() => {});
  }

  const parsedLines = createMemo(() => parseTranscriptLines(notesQuery.data()?.content ?? ''));

  return (
    <div class="project-audio-layout">
      <div class="project-l2-card project-audio-player-card">
        <div class="project-audio-header">
          <div class="project-audio-title-wrap">
            <Icon name="fileAudio" size="md" />
            <div>
              <strong>{props.file.name}</strong>
              <div class="project-conv-meta">
                {props.file.ext.replace(/^\./, '').toUpperCase()} · {formatBytes(props.file.size)}
              </div>
            </div>
          </div>
          <Show when={props.canWrite}>
            <button
              type="button"
              class="project-neutral-cta"
              disabled={transcribing()}
              onClick={() => void handleTranscribe()}
            >
              <Icon name="sparkles" size="xs" />
              <span>
                {t(transcribing() ? 'desktop.projects.transcribingAudio' : 'desktop.projects.transcribeAudio')}
              </span>
            </button>
          </Show>
        </div>

        <Show
          when={audioUrl()}
          fallback={<p class="project-conv-meta">{t('desktop.projects.audioRemotePlaybackHint')}</p>}
        >
          {(src) => (
            <audio
              ref={(el) => {
                audioEl = el;
              }}
              class="project-audio-element"
              controls
              preload="metadata"
              src={src()}
            />
          )}
        </Show>
      </div>

      <div class="project-l2-card project-audio-transcript-card">
        <div class="project-audio-transcript-head">
          <strong>{t('desktop.projects.audioTranscriptTitle')}</strong>
          <span class="project-conv-meta">{companionRelPath().split('/').pop()}</span>
        </div>
        <Show
          when={parsedLines().length > 0}
          fallback={<p class="project-conv-meta">{t('desktop.projects.audioNoTranscript')}</p>}
        >
          <div class="project-audio-segments">
            <For each={parsedLines()}>
              {(line) => (
                <div class="project-audio-segment-row">
                  <Show when={line.seconds !== undefined && line.label}>
                    <button type="button" class="project-audio-ts-chip" onClick={() => seekTo(line.seconds!)}>
                      {line.label}
                    </button>
                  </Show>
                  <span class="project-audio-segment-text">{line.text}</span>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}
