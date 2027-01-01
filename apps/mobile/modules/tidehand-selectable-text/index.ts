import type React from 'react';
import { createElement } from 'react';
import { Platform, View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';

export type SelectableSegmentStyle =
  | 'body'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'heading4'
  | 'heading5'
  | 'heading6'
  | 'bold'
  | 'italic'
  | 'bold_italic'
  | 'strike'
  | 'inline_code'
  | 'code_block'
  | 'quote'
  | 'link'
  | 'mention'
  | 'list_marker'
  | 'muted_body'
  | 'muted';

export interface SelectableSegment {
  text: string;
  style: SelectableSegmentStyle;
  indent?: number;
  hangingIndent?: number;
  paragraphSpacingBefore?: number;
  linkUrl?: string;
}

export interface SelectableThemePalette {
  text: string;
  textStrong?: string;
  textSecondary: string;
  muted: string;
  accent: string;
  codeText: string;
  codeBg: string;
  quoteBorder: string;
  selectionTint: string;
}

export type SelectableMenuActionId =
  | 'quote'
  | 'side_question'
  | 'ask_ai'
  | 'fact_check'
  | 'extract_note'
  | 'append_daily'
  | 'copy_markdown'
  | 'share';

export interface SelectableMenuActionSpec {
  id: SelectableMenuActionId;
  title: string;
}

export interface SelectableSelectionEvent {
  start: number;
  end: number;
  selectedText: string;
  hasSelection: boolean;
}

export interface SelectableMenuActionEvent {
  actionId: string;
  selectedText: string;
  start: number;
  end: number;
}

export interface SelectableCommand {
  seq: number;
  kind: 'clear' | 'select_all';
}

export interface AttachedAndroidMenuActionEvent {
  registration: string;
  actionId: string;
  selectedText: string;
  start: number;
  end: number;
}

interface NativeDocumentViewProps extends ViewProps {
  segments: readonly SelectableSegment[];
  themePalette: SelectableThemePalette;
  baseFontSize: number;
  bottomInset?: number;
  menuActions: readonly SelectableMenuActionSpec[];
  command?: SelectableCommand | null;
  onSelectionChange?: (event: { nativeEvent?: SelectableSelectionEvent }) => void;
  onMenuAction?: (event: { nativeEvent?: SelectableMenuActionEvent }) => void;
  onLinkPress?: (event: { nativeEvent?: { url?: string } }) => void;
}

interface NativeInlineTextViewProps extends ViewProps {
  segments: readonly SelectableSegment[];
  themePalette: SelectableThemePalette;
  baseFontSize: number;
  lineHeight?: number;
  selectable?: boolean;
  menuActions: readonly SelectableMenuActionSpec[];
  onContentHeightChange?: (event: { nativeEvent?: { height?: number } }) => void;
  onMenuAction?: (event: { nativeEvent?: SelectableMenuActionEvent }) => void;
  onLinkPress?: (event: { nativeEvent?: { url?: string } }) => void;
}

interface NativeSelectableModuleApi {
  attachSelectionMenu?(tag: number, registration: string, actions: readonly SelectableMenuActionSpec[]): Promise<void>;
  detachSelectionMenu?(registration: string): Promise<void>;
  addListener?(
    name: 'onAttachedMenuAction',
    handler: (event: AttachedAndroidMenuActionEvent) => void,
  ): { remove(): void };
}

let nativeModule: NativeSelectableModuleApi | null = null;
let NativeDocumentView: React.ComponentType<NativeDocumentViewProps> | null = null;
let NativeInlineView: React.ComponentType<NativeInlineTextViewProps> | null = null;

if (Platform.OS === 'ios' || Platform.OS === 'android') {
  try {
    nativeModule = requireOptionalNativeModule<NativeSelectableModuleApi>('TideHandSelectableText');
    if (nativeModule) {
      NativeDocumentView = requireNativeViewManager<NativeDocumentViewProps>('TideHandSelectableText');
    }
  } catch {
    nativeModule = null;
    NativeDocumentView = null;
  }
}

if (Platform.OS === 'ios') {
  try {
    const inlineMod = requireOptionalNativeModule('TideHandInlineSelectableText');
    if (inlineMod) {
      NativeInlineView = requireNativeViewManager<NativeInlineTextViewProps>('TideHandInlineSelectableText');
    }
  } catch {
    NativeInlineView = null;
  }
}

export function isNativeSelectableDocumentAvailable(): boolean {
  return NativeDocumentView !== null;
}

export function isNativeInlineSelectableTextAvailable(): boolean {
  return Platform.OS === 'ios' && NativeInlineView !== null;
}

export function isNativeAndroidSelectionMenuAvailable(): boolean {
  return (
    Platform.OS === 'android' &&
    nativeModule !== null &&
    typeof nativeModule.attachSelectionMenu === 'function' &&
    typeof nativeModule.detachSelectionMenu === 'function'
  );
}

export async function attachAndroidSelectionMenu(
  tag: number,
  registration: string,
  actions: readonly SelectableMenuActionSpec[],
): Promise<void> {
  if (!isNativeAndroidSelectionMenuAvailable() || !nativeModule?.attachSelectionMenu) return;
  await nativeModule.attachSelectionMenu(tag, registration, actions);
}

export async function detachAndroidSelectionMenu(registration: string): Promise<void> {
  if (!isNativeAndroidSelectionMenuAvailable() || !nativeModule?.detachSelectionMenu) return;
  await nativeModule.detachSelectionMenu(registration);
}

export function addAndroidSelectionMenuListener(
  handler: (event: AttachedAndroidMenuActionEvent) => void,
): { remove(): void } | null {
  if (!isNativeAndroidSelectionMenuAvailable() || !nativeModule?.addListener) return null;
  return nativeModule.addListener('onAttachedMenuAction', handler);
}

export interface SelectableDocumentNativeViewProps {
  segments: readonly SelectableSegment[];
  themePalette: SelectableThemePalette;
  baseFontSize: number;
  bottomInset?: number;
  menuActions: readonly SelectableMenuActionSpec[];
  command?: SelectableCommand | null;
  style?: StyleProp<ViewStyle>;
  onSelectionChange?: (event: SelectableSelectionEvent) => void;
  onMenuAction?: (event: SelectableMenuActionEvent) => void;
  onLinkPress?: (url: string) => void;
}

export function SelectableDocumentNativeView(props: SelectableDocumentNativeViewProps): React.ReactElement | null {
  if (!NativeDocumentView) {
    return createElement(View, { style: props.style });
  }
  return createElement(NativeDocumentView, {
    segments: props.segments,
    themePalette: props.themePalette,
    baseFontSize: props.baseFontSize,
    bottomInset: props.bottomInset,
    menuActions: props.menuActions,
    command: props.command ?? null,
    style: props.style,
    onSelectionChange: props.onSelectionChange
      ? (e) => {
          const payload = e?.nativeEvent;
          if (payload) props.onSelectionChange?.(payload);
        }
      : undefined,
    onMenuAction: props.onMenuAction
      ? (e) => {
          const payload = e?.nativeEvent;
          if (payload && typeof payload.actionId === 'string') {
            props.onMenuAction?.(payload);
          }
        }
      : undefined,
    onLinkPress: props.onLinkPress
      ? (e) => {
          const url = e?.nativeEvent?.url;
          if (typeof url === 'string' && url) props.onLinkPress?.(url);
        }
      : undefined,
  });
}

export interface InlineSelectableTextNativeViewProps {
  segments: readonly SelectableSegment[];
  themePalette: SelectableThemePalette;
  baseFontSize: number;
  lineHeight?: number;
  selectable?: boolean;
  menuActions: readonly SelectableMenuActionSpec[];
  style?: StyleProp<ViewStyle>;
  onContentHeightChange?: (height: number) => void;
  onMenuAction?: (event: SelectableMenuActionEvent) => void;
  onLinkPress?: (url: string) => void;
}

export function InlineSelectableTextNativeView(props: InlineSelectableTextNativeViewProps): React.ReactElement | null {
  if (!NativeInlineView) {
    return null;
  }
  return createElement(NativeInlineView, {
    segments: props.segments,
    themePalette: props.themePalette,
    baseFontSize: props.baseFontSize,
    lineHeight: props.lineHeight,
    selectable: props.selectable ?? true,
    menuActions: props.menuActions,
    style: props.style,
    onContentHeightChange: props.onContentHeightChange
      ? (e) => {
          const h = e?.nativeEvent?.height;
          if (typeof h === 'number' && Number.isFinite(h) && h > 0) {
            props.onContentHeightChange?.(h);
          }
        }
      : undefined,
    onMenuAction: props.onMenuAction
      ? (e) => {
          const payload = e?.nativeEvent;
          if (payload && typeof payload.actionId === 'string') {
            props.onMenuAction?.(payload);
          }
        }
      : undefined,
    onLinkPress: props.onLinkPress
      ? (e) => {
          const url = e?.nativeEvent?.url;
          if (typeof url === 'string' && url) props.onLinkPress?.(url);
        }
      : undefined,
  });
}
