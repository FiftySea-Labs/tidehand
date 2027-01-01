import { buildEffectiveAclSignature } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { formatShortcutDisplay } from '../../../app/shortcuts';
import { usePreferences } from '../../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../../ui/AnchoredMenuPortal';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { toast } from '../../../ui/toast';
import { requestTree } from '../project-directory-shortcuts';
import { newEntryDirectory, noteTarget } from '../project-entry-navigation';
import { supportsReceipts } from '../project-operation-feedback';
import type { RegisteredSelectionWorkflows } from './ProjectSelectionActions';
import { suggestedSelectionTitle } from './project-selection-target';

interface ReadExtractSnapshot {
  text: string;
  projectId: string;
  sourcePath: string;
  scopeKey: string;
  mutationId: string;
}

export interface ProjectDocContextMenuProps {
  open: boolean;
  anchorPoint?: AnchorPoint;
  projectId: string;
  relPath: string;
  selectedText: string;
  fullMarkdownText?: string;
  isEditableStage: boolean;
  isMarkdown: boolean;
  canWrite: boolean;
  onClose: () => void;
  onAskAiSelection?: (payload: { selectedText: string; promptPrefix: string }) => void;
  onQuoteWholeFile?: () => void;
  onInlineAiPolish?: () => void;
  onInlineAiConcise?: () => void;
  onInlineAiCustom?: (anchorPoint?: AnchorPoint) => void;
  onToggleInlineFormat?: (marker: '**' | '*' | '~~' | '`') => void;
  onInsertLink?: () => void;
  onInsertTable?: () => void;
  onInsertCodeBlock?: () => void;
  onInsertImage?: () => void;
  onOpenSnippets?: (anchorPoint?: AnchorPoint) => void;
  onSwitchToEdit?: () => void;
  onSwitchToRead?: () => void;
  onCutSelection?: () => void;
  onPasteAtCursor?: () => void;
  workflows?: RegisteredSelectionWorkflows;
  onFileMutated?: () => void;
  onOpenExtractedFile?: (relPath: string) => void;
}

export function ProjectDocContextMenu(props: ProjectDocContextMenuProps) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const [readExtractReq, setReadExtractReq] = createSignal<ReadExtractSnapshot>();
  const [extractName, setExtractName] = createSignal('');
  const [extractBusy, setExtractBusy] = createSignal(false);
  const [extractError, setExtractError] = createSignal('');
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const canReadExtract = () =>
    props.canWrite &&
    (!remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('project-selection-v1')));

  const scopeIdentity = createMemo(() =>
    JSON.stringify([
      remote.activeHost()?.hostId ?? 'local',
      buildEffectiveAclSignature(remote.activeHost()?.effectiveAcl),
      props.projectId,
      props.relPath,
      canReadExtract(),
    ]),
  );

  createEffect(
    () => [scopeIdentity(), readExtractReq()] as const,
    ([curScope, req]) => {
      if (req && req.scopeKey !== curScope) {
        setReadExtractReq(undefined);
      }
    },
  );

  const hasSelection = () => props.selectedText.trim().length > 0;
  const kbd = (chord: string) => formatShortcutDisplay(chord, t);

  async function copyText(text: string) {
    props.onClose();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('common.action.copied'));
    } catch (err) {
      toast.error(formatError(err).message);
    }
  }

  function startReadExtract() {
    const text = props.selectedText;
    props.onClose();
    if (!canReadExtract() || !text.trim()) return;
    setExtractName(suggestedSelectionTitle(text));
    setExtractError('');
    setReadExtractReq({
      text,
      projectId: props.projectId,
      sourcePath: props.relPath,
      scopeKey: scopeIdentity(),
      mutationId: crypto.randomUUID(),
    });
  }

  async function submitReadExtract(e: Event) {
    e.preventDefault();
    const req = readExtractReq();
    if (!req || extractBusy()) return;
    if (disposed || !canReadExtract() || req.scopeKey !== scopeIdentity()) {
      setExtractError(t('desktop.projects.selectionChanged'));
      return;
    }
    const dir = newEntryDirectory({ kind: 'file', relPath: req.sourcePath });
    const parsed = !/[/\\\r\n]/.test(extractName()) ? noteTarget(extractName(), dir) : undefined;
    if (!parsed) {
      setExtractError(t('desktop.projects.navInvalidPath'));
      return;
    }
    if (parsed.relPath === req.sourcePath) {
      setExtractError(t('desktop.projects.navExisting'));
      return;
    }
    setExtractBusy(true);
    setExtractError('');
    try {
      const res = await invoke<{ relPath: string; existed?: boolean }>('projects.files.createEntry', {
        projectId: req.projectId,
        parentRelDir: parsed.directory,
        name: parsed.name,
        kind: 'md',
        initialContent: req.text,
        ...(supportsReceipts(remote) ? { clientMutationId: req.mutationId } : {}),
      });
      if (disposed || readExtractReq()?.mutationId !== req.mutationId || req.scopeKey !== scopeIdentity()) return;
      if (res.existed) {
        setExtractError(t('desktop.projects.navExisting'));
        return;
      }
      setReadExtractReq(undefined);
      props.onFileMutated?.();
      toast.success(t('desktop.projects.convSavedToNote', { path: res.relPath }), {
        action: props.onOpenExtractedFile
          ? {
              label: t('desktop.projects.convActionOpenNote'),
              onClick: () => {
                if (!disposed && req.scopeKey === scopeIdentity()) {
                  props.onOpenExtractedFile?.(res.relPath);
                }
              },
            }
          : undefined,
      });
    } catch (err) {
      if (disposed || readExtractReq()?.mutationId !== req.mutationId) return;
      setExtractError(
        err instanceof Error && err.message === 'FILE_ALREADY_EXISTS'
          ? t('desktop.projects.navExisting')
          : formatError(err).message,
      );
    } finally {
      if (!disposed) setExtractBusy(false);
    }
  }

  return (
    <>
      <AnchoredMenuPortal
        open={props.open}
        anchorPoint={props.anchorPoint}
        align="start"
        minWidth={236}
        class="project-portal-menu project-doc-context-menu"
        onClose={props.onClose}
      >
        <Show
          when={hasSelection()}
          fallback={
            <Show
              when={props.isEditableStage}
              fallback={
                <>
                  <Show when={props.onSwitchToEdit}>
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => {
                        props.onClose();
                        props.onSwitchToEdit?.();
                      }}
                    >
                      <Icon name="edit" size="sm" />
                      <span class="project-tree-name">{t('desktop.projects.editHere')}</span>
                      <span class="project-menu-kbd">{kbd('Mod+E')}</span>
                    </button>
                  </Show>
                  <Show when={props.onQuoteWholeFile}>
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => {
                        props.onClose();
                        props.onQuoteWholeFile?.();
                      }}
                    >
                      <Icon name="chat" size="sm" />
                      <span class="project-tree-name">{t('desktop.projects.mentionInChat')}</span>
                    </button>
                  </Show>
                  <Show when={props.fullMarkdownText !== undefined}>
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => void copyText(props.fullMarkdownText ?? '')}
                    >
                      <Icon name="copy" size="sm" />
                      <span class="project-tree-name">{t('desktop.projects.copyFullMarkdown')}</span>
                    </button>
                  </Show>
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      props.onClose();
                      requestTree({ action: 'reveal', projectId: props.projectId, path: props.relPath });
                    }}
                  >
                    <Icon name="search" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.navReveal')}</span>
                  </button>
                </>
              }
            >
              <Show when={props.onInlineAiCustom}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    const pt = props.anchorPoint;
                    props.onClose();
                    props.onInlineAiCustom?.(pt);
                  }}
                >
                  <Icon name="sparkles" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.slashAi')}</span>
                  <span class="project-menu-kbd">{kbd('Mod+J')}</span>
                </button>
              </Show>
              <Show when={props.onPasteAtCursor}>
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    props.onClose();
                    props.onPasteAtCursor?.();
                  }}
                >
                  <Icon name="file" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.ctxPaste')}</span>
                  <span class="project-menu-kbd">{kbd('Mod+V')}</span>
                </button>
              </Show>
              <Show when={props.isMarkdown}>
                <div class="project-popover-divider" />
                <Show when={props.onInsertTable}>
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      props.onClose();
                      props.onInsertTable?.();
                    }}
                  >
                    <Icon name="fileSheet" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.slashTable')}</span>
                  </button>
                </Show>
                <Show when={props.onInsertCodeBlock}>
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      props.onClose();
                      props.onInsertCodeBlock?.();
                    }}
                  >
                    <Icon name="fileCode" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.slashCode')}</span>
                  </button>
                </Show>
                <Show when={props.onInsertImage}>
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      props.onClose();
                      props.onInsertImage?.();
                    }}
                  >
                    <Icon name="image" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.insertImage')}</span>
                  </button>
                </Show>
                <Show when={props.onOpenSnippets}>
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      const pt = props.anchorPoint;
                      props.onClose();
                      props.onOpenSnippets?.(pt);
                    }}
                  >
                    <Icon name="plus" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.insertSnippet')}</span>
                  </button>
                </Show>
              </Show>
              <Show when={props.onSwitchToRead}>
                <div class="project-popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  class="project-popover-item"
                  onClick={() => {
                    props.onClose();
                    props.onSwitchToRead?.();
                  }}
                >
                  <Icon name="eye" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.switchToReadMode')}</span>
                  <span class="project-menu-kbd">{kbd('Mod+E')}</span>
                </button>
              </Show>
            </Show>
          }
        >
          {/* Active Selection Context Menu (Shared across Read, Live Preview, Split, Secondary Split, and Source) */}
          <Show when={props.isEditableStage && props.isMarkdown && props.onToggleInlineFormat}>
            <div class="project-ctx-format-strip">
              <button
                type="button"
                class="project-ctx-format-btn"
                title={`${t('desktop.projects.fmtBold')} (${kbd('Mod+B')})`}
                aria-label={t('desktop.projects.fmtBold')}
                onClick={() => {
                  props.onClose();
                  props.onToggleInlineFormat?.('**');
                }}
              >
                <strong>B</strong>
              </button>
              <button
                type="button"
                class="project-ctx-format-btn"
                title={`${t('desktop.projects.fmtItalic')} (${kbd('Mod+I')})`}
                aria-label={t('desktop.projects.fmtItalic')}
                onClick={() => {
                  props.onClose();
                  props.onToggleInlineFormat?.('*');
                }}
              >
                <em>I</em>
              </button>
              <button
                type="button"
                class="project-ctx-format-btn"
                title={`${t('desktop.projects.fmtStrike')} (${kbd('Mod+Shift+X')})`}
                aria-label={t('desktop.projects.fmtStrike')}
                onClick={() => {
                  props.onClose();
                  props.onToggleInlineFormat?.('~~');
                }}
              >
                <s>S</s>
              </button>
              <button
                type="button"
                class="project-ctx-format-btn"
                title={`${t('desktop.projects.fmtInlineCode')} (${kbd('Mod+Shift+E')})`}
                aria-label={t('desktop.projects.fmtInlineCode')}
                onClick={() => {
                  props.onClose();
                  props.onToggleInlineFormat?.('`');
                }}
              >
                {'</>'}
              </button>
              <Show when={props.onInsertLink}>
                <button
                  type="button"
                  class="project-ctx-format-btn"
                  title={`${t('desktop.projects.fmtLink')} (${kbd('Mod+K')})`}
                  aria-label={t('desktop.projects.fmtLink')}
                  onClick={() => {
                    props.onClose();
                    props.onInsertLink?.();
                  }}
                >
                  <Icon name="link" size="xs" />
                </button>
              </Show>
            </div>
            <div class="project-popover-divider" />
          </Show>

          <Show when={props.onAskAiSelection}>
            <button
              type="button"
              role="menuitem"
              class="project-popover-item"
              onClick={() => {
                const selectedText = props.selectedText;
                props.onClose();
                props.onAskAiSelection?.({
                  selectedText,
                  promptPrefix: t('desktop.projects.aiAskSelectionPrompt'),
                });
              }}
            >
              <Icon name="chat" size="sm" />
              <span class="project-tree-name">{t('desktop.projects.quoteSelectionToChat')}</span>
              <span class="project-menu-kbd">{kbd('Mod+Shift+L')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="project-popover-item"
              onClick={() => {
                const selectedText = props.selectedText;
                props.onClose();
                props.onAskAiSelection?.({
                  selectedText,
                  promptPrefix: t('desktop.projects.aiFactCheckSelectionPrompt'),
                });
              }}
            >
              <Icon name="search" size="sm" />
              <span class="project-tree-name">{t('desktop.projects.aiFactCheckSelection')}</span>
            </button>
          </Show>

          <Show when={props.isEditableStage && props.onInlineAiPolish}>
            <div class="project-popover-divider" />
            <button
              type="button"
              role="menuitem"
              class="project-popover-item"
              onClick={() => {
                props.onClose();
                props.onInlineAiPolish?.();
              }}
            >
              <Icon name="sparkles" size="sm" />
              <span class="project-tree-name">{t('desktop.projects.aiInlinePolish')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="project-popover-item"
              onClick={() => {
                props.onClose();
                props.onInlineAiConcise?.();
              }}
            >
              <Icon name="sparkles" size="sm" />
              <span class="project-tree-name">{t('desktop.projects.aiInlineConcise')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="project-popover-item"
              onClick={() => {
                const pt = props.anchorPoint;
                props.onClose();
                props.onInlineAiCustom?.(pt);
              }}
            >
              <Icon name="edit" size="sm" />
              <span class="project-tree-name">{t('desktop.projects.aiInlineCustom')}</span>
              <span class="project-menu-kbd">{kbd('Mod+J')}</span>
            </button>
          </Show>

          <Show
            when={
              (props.isEditableStage && props.isMarkdown && props.workflows) ||
              (!props.isEditableStage && canReadExtract())
            }
          >
            <div class="project-popover-divider" />
            <Show
              when={props.isEditableStage && props.workflows}
              fallback={
                <button type="button" role="menuitem" class="project-popover-item" onClick={startReadExtract}>
                  <Icon name="file" size="sm" />
                  <span class="project-tree-name">{t('desktop.projects.selectionExtract')}</span>
                </button>
              }
            >
              {(wf) => (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      props.onClose();
                      wf().openBlocks();
                    }}
                  >
                    <Icon name="list" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.moduleBlocks')}</span>
                  </button>
                  <Show when={wf().canExtract()}>
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => {
                        props.onClose();
                        wf().extract();
                      }}
                    >
                      <Icon name="file" size="sm" />
                      <span class="project-tree-name">{t('desktop.projects.selectionExtract')}</span>
                    </button>
                  </Show>
                  <Show when={wf().canAppendDaily()}>
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => {
                        props.onClose();
                        wf().appendDaily();
                      }}
                    >
                      <Icon name="calendar" size="sm" />
                      <span class="project-tree-name">{t('desktop.projects.selectionAppend')}</span>
                    </button>
                  </Show>
                  <Show when={wf().canTransfer()}>
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => {
                        props.onClose();
                        wf().appendToDoc();
                      }}
                    >
                      <Icon name="plus" size="sm" />
                      <span class="project-tree-name">{t('desktop.projects.moduleAppend')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      class="project-popover-item"
                      onClick={() => {
                        props.onClose();
                        wf().moveToDoc();
                      }}
                    >
                      <Icon name="arrowUpRight" size="sm" />
                      <span class="project-tree-name">{t('desktop.projects.moduleMove')}</span>
                    </button>
                  </Show>
                  <button
                    type="button"
                    role="menuitem"
                    class="project-popover-item"
                    onClick={() => {
                      props.onClose();
                      wf().saveSnippet();
                    }}
                  >
                    <Icon name="star" size="sm" />
                    <span class="project-tree-name">{t('desktop.projects.saveSnippet')}</span>
                  </button>
                </>
              )}
            </Show>
          </Show>

          <div class="project-popover-divider" />
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => void copyText(props.selectedText)}
          >
            <Icon name="copy" size="sm" />
            <span class="project-tree-name">{t('common.action.copy')}</span>
            <span class="project-menu-kbd">{kbd('Mod+C')}</span>
          </button>
          <Show when={props.isEditableStage && props.onCutSelection}>
            <button
              type="button"
              role="menuitem"
              class="project-popover-item"
              onClick={() => {
                props.onClose();
                props.onCutSelection?.();
              }}
            >
              <Icon name="edit" size="sm" />
              <span class="project-tree-name">{t('desktop.projects.ctxCut')}</span>
              <span class="project-menu-kbd">{kbd('Mod+X')}</span>
            </button>
          </Show>
        </Show>
      </AnchoredMenuPortal>

      <Show when={readExtractReq()}>
        {(req) => (
          <Modal
            title={t('desktop.projects.selectionExtract')}
            onClose={() => setReadExtractReq(undefined)}
            preventDismiss={extractBusy()}
          >
            <form
              class="form"
              style={{ display: 'grid', gap: '12px', 'grid-template-columns': 'minmax(0, 1fr)' }}
              onSubmit={(e) => void submitReadExtract(e)}
            >
              <label class="field">
                <span>{t('desktop.projects.colName')}</span>
                <input
                  autofocus
                  required
                  maxlength={160}
                  type="text"
                  disabled={extractBusy()}
                  value={extractName()}
                  onFocus={(e) => e.currentTarget.select()}
                  onInput={(e) => {
                    setExtractName(e.currentTarget.value);
                    setExtractError('');
                  }}
                />
              </label>
              <div
                style={{
                  'white-space': 'pre-wrap',
                  'overflow-wrap': 'anywhere',
                  'max-height': '18vh',
                  overflow: 'auto',
                }}
              >
                {req().text}
              </div>
              <Show when={extractError()}>
                <div role="alert">{extractError()}</div>
              </Show>
              <div class="project-modal-actions">
                <Action disabled={extractBusy()} onClick={() => setReadExtractReq(undefined)}>
                  {t('desktop.projects.cancelEdit')}
                </Action>
                <button type="submit" class="project-neutral-cta" disabled={extractBusy() || !extractName().trim()}>
                  {t('desktop.projects.selectionExtract')}
                </button>
              </div>
            </form>
          </Modal>
        )}
      </Show>
    </>
  );
}
