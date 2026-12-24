import { createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { AnchoredMenuPortal } from '../../../ui/AnchoredMenuPortal';
import { Icon } from '../../../ui/icons';
import {
  PROJECT_ICON_CHOICES,
  PROJECT_TONES,
  projectToneCssVars,
  type ProjectIconName,
  type ProjectTone,
} from '../project-identity';
import { ProjectIdentityBadge } from '../ProjectIdentityBadge';

export function ProjectIdentityPopover(props: {
  projectId: string;
  icon: ProjectIconName;
  color: ProjectTone;
  templateId?: string;
  editable: boolean;
  busy?: boolean;
  onSelectTone: (tone: ProjectTone) => void;
  onSelectIcon: (icon: ProjectIconName) => void;
}) {
  const { t } = usePreferences();
  const [open, setOpen] = createSignal(false);
  let anchorRef: HTMLButtonElement | undefined;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        class={['ps-identity-trigger', { 'is-editable': props.editable }]}
        disabled={!props.editable || props.busy}
        aria-label={t('desktop.projects.identitySection')}
        aria-expanded={open() ? 'true' : 'false'}
        onClick={() => {
          if (props.editable) setOpen((v) => !v);
        }}
      >
        <ProjectIdentityBadge
          projectId={props.projectId}
          icon={props.icon}
          color={props.color}
          templateId={props.templateId}
          size="lg"
        />
        <Show when={props.editable}>
          <span class="ps-identity-edit-dot" aria-hidden="true">
            <Icon name="edit" size="xs" />
          </span>
        </Show>
      </button>

      <AnchoredMenuPortal
        open={open() && props.editable}
        anchorEl={anchorRef}
        minWidth={264}
        class="ps-identity-popover"
        onClose={() => setOpen(false)}
      >
        <div class="ps-identity-popover-body" style={projectToneCssVars(props.color)}>
          <div class="ps-popover-label">{t('desktop.projects.identityTone')}</div>
          <div class="project-tone-row" role="radiogroup" aria-label={t('desktop.projects.identityTone')}>
            <For each={PROJECT_TONES}>
              {(tone) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={props.color === tone ? 'true' : 'false'}
                  aria-label={tone}
                  class={['project-tone-swatch', { 'is-selected': props.color === tone }]}
                  style={{ '--swatch-color': `var(--tone-${tone}-swatch)` }}
                  onClick={() => props.onSelectTone(tone)}
                />
              )}
            </For>
          </div>

          <div class="ps-popover-label">{t('desktop.projects.identityIcon')}</div>
          <div class="project-icon-grid" role="radiogroup" aria-label={t('desktop.projects.identityIcon')}>
            <For each={PROJECT_ICON_CHOICES}>
              {(iconName) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={props.icon === iconName ? 'true' : 'false'}
                  aria-label={iconName}
                  class={['project-icon-choice', { 'is-selected': props.icon === iconName }]}
                  onClick={() => props.onSelectIcon(iconName)}
                >
                  <Icon name={iconName} size="sm" />
                </button>
              )}
            </For>
          </div>
        </div>
      </AnchoredMenuPortal>
    </>
  );
}
