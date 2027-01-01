import { toggleMarkdownTaskCheckboxAt } from '@tidehand/composer-kit';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type NativeSyntheticEvent,
  type TextInputContentSizeChangeEventData,
  type TextInputSelectionChangeEventData,
} from 'react-native';
import { RichMessageContent } from '../../../components/RichMessageContent';
import type { MobileResolvedLocalImage } from '../../../components/rich-content/MobileMarkdownImage';
import type { MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { formatProjectWikiLinksForPreview } from '../projectMarkdownHelpers';
import {
  classifyBlockKind,
  reconcileActiveSliceAfterProgrammaticEdit,
  splitMarkdownIntoEditableBlocks,
  type EditableBlockKind,
  type EditableMarkdownBlock,
} from './mobileEditorDomainHelpers';

const MONO_FONT = Platform.select({ ios: 'Menlo', default: 'monospace' });

export interface LivePreviewProgrammaticEdit {
  start: number;
  end: number;
  changeFrom?: number;
  changeTo?: number;
  insertedLength?: number;
  seq: number;
}

/**
 * Interactive Block-Level Live Preview canvas:
 * - Inactive blocks render through `RichMessageContent` on warm paper (`theme.colors.proseBody` ink,
 *   proportional headings, clickable task checkboxes, L2 tables, code & math).
 * - Tapping a block (or typing into an empty document) mounts a single stable frameless `<TextInput>`
 *   inside `blocksColumn` without remounting mid-typing (100% CJK Pinyin IME `markedTextRange` safe).
 */
export function MobileLivePreviewCanvas(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  value: string;
  isWide?: boolean;
  headerSlot?: ReactNode;
  footerSlot?: ReactNode;
  bottomClearance?: number;
  jumpToOffset?: { offset: number; length?: number; seq: number } | null;
  programmaticEdit?: LivePreviewProgrammaticEdit | null;
  onChange: (next: string) => void;
  onGlobalSelectionChange: (sel: { start: number; end: number }) => void;
  onFocusStateChange?: (focused: boolean) => void;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
}) {
  const { theme, language, value } = props;
  const c = theme.colors;

  // Locked editing slice while a block `<TextInput>` is actively focused so typing `\n\n` or `0 -> 1` char never unmounts mid-IME.
  const [activeSlice, setActiveSlice] = useState<{ start: number; end: number } | null>(() =>
    value.length === 0 ? { start: 0, end: 0 } : null,
  );
  const [localPendingSel, setLocalPendingSel] = useState<{ start: number; end: number } | undefined>(undefined);
  // Track measured content height keyed by block start offset so iOS Fabric multiline TextInput (`scrollEnabled={false}`)
  // expands immediately when typing wraps onto a new line without empty-to-non-empty reset races or block-switch flicker.
  const [measuredBlock, setMeasuredBlock] = useState<{ start: number; height: number } | undefined>(undefined);
  const activeInputRef = useRef<TextInput>(null);
  const selTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSliceRef = useRef(activeSlice);
  activeSliceRef.current = activeSlice;

  const isDocEmpty = value.length === 0;
  useEffect(() => {
    if (isDocEmpty) setMeasuredBlock(undefined);
  }, [isDocEmpty]);

  useEffect(
    () => () => {
      if (selTimerRef.current) clearTimeout(selTimerRef.current);
    },
    [],
  );

  // Keep empty documents stably bound to `{ start: 0, end: 0 }` inside the same `blocksColumn` subtree.
  const effectiveSlice = activeSlice ?? (value.length === 0 ? { start: 0, end: 0 } : null);

  const segments = useMemo(() => {
    if (
      !effectiveSlice ||
      effectiveSlice.start < 0 ||
      effectiveSlice.end > value.length ||
      effectiveSlice.start > effectiveSlice.end
    ) {
      return {
        before: splitMarkdownIntoEditableBlocks(value),
        active: null as EditableMarkdownBlock | null,
        after: [] as EditableMarkdownBlock[],
      };
    }
    const prefix = value.slice(0, effectiveSlice.start);
    const activeRaw = value.slice(effectiveSlice.start, effectiveSlice.end);
    const suffix = value.slice(effectiveSlice.end);
    const before = splitMarkdownIntoEditableBlocks(prefix);
    const afterRaw = splitMarkdownIntoEditableBlocks(suffix).map((b, idx) => ({
      ...b,
      index: before.length + 1 + idx,
      start: b.start + effectiveSlice.end,
      end: b.end + effectiveSlice.end,
    }));
    return {
      before,
      active: {
        index: before.length,
        start: effectiveSlice.start,
        end: effectiveSlice.end,
        raw: activeRaw,
        sep: '',
        kind: classifyBlockKind(activeRaw),
      },
      after: afterRaw,
    };
  }, [effectiveSlice, value]);

  // Reconcile `activeSlice` losslessly whenever a toolbar button, hardware shortcut, wiki completion, AI rewrite, or Undo/Redo edits `value`.
  useEffect(() => {
    const edit = props.programmaticEdit;
    if (!edit) return;
    const reconciled = reconcileActiveSliceAfterProgrammaticEdit(activeSliceRef.current, {
      nextValue: value,
      selectionStart: edit.start,
      selectionEnd: edit.end,
      changeFrom: edit.changeFrom,
      changeTo: edit.changeTo,
      insertedLength: edit.insertedLength,
    });
    activeSliceRef.current = reconciled.slice;
    setActiveSlice(reconciled.slice);
    setLocalPendingSel(reconciled.localSelection);
    requestAnimationFrame(() => {
      activeInputRef.current?.focus();
    });
    if (selTimerRef.current) clearTimeout(selTimerRef.current);
    selTimerRef.current = setTimeout(() => setLocalPendingSel(undefined), 64);
  }, [props.programmaticEdit?.seq]);

  useEffect(() => {
    if (!props.jumpToOffset) return;
    const pos = Math.max(0, Math.min(props.jumpToOffset.offset, value.length));
    const end = Math.min(value.length, pos + (props.jumpToOffset.length ?? 0));
    const blocks = splitMarkdownIntoEditableBlocks(value);
    const hit = blocks.find((b) => pos >= b.start && pos <= b.end) ?? blocks[0] ?? { start: 0, end: value.length };
    const nextSlice = { start: hit.start, end: Math.max(hit.end, end) };
    activeSliceRef.current = nextSlice;
    setActiveSlice(nextSlice);
    setLocalPendingSel({ start: Math.max(0, pos - hit.start), end: Math.max(0, end - hit.start) });
    requestAnimationFrame(() => activeInputRef.current?.focus());
    if (selTimerRef.current) clearTimeout(selTimerRef.current);
    selTimerRef.current = setTimeout(() => setLocalPendingSel(undefined), 64);
  }, [props.jumpToOffset?.seq]);

  const activateBlock = (block: EditableMarkdownBlock) => {
    const nextSlice = { start: block.start, end: block.end };
    activeSliceRef.current = nextSlice;
    setActiveSlice(nextSlice);
    props.onGlobalSelectionChange({ start: block.end, end: block.end });
    requestAnimationFrame(() => {
      activeInputRef.current?.focus();
    });
  };

  const renderInactiveBlock = (block: EditableMarkdownBlock) => {
    if (!block.raw.trim()) return null;
    const previewMd = formatProjectWikiLinksForPreview(block.raw);
    return (
      <Pressable
        key={`lp-b-${block.start}`}
        onPress={() => activateBlock(block)}
        testID={`livePreview.block.${block.index}`}
        style={({ pressed }) => [styles.inactiveBlock, pressed ? { backgroundColor: c.quiet } : null]}
      >
        <RichMessageContent
          text={previewMd}
          language={language}
          selectable={false}
          onResolveLocalImage={props.onResolveLocalImage}
          onOpenPdfCitation={props.onOpenPdfCitation}
          onOpenWikiLink={props.onOpenWikiLink}
          onToggleTaskCheckbox={(localTaskIndex) => {
            const toggledRaw = toggleMarkdownTaskCheckboxAt(block.raw, localTaskIndex);
            if (!toggledRaw) return;
            const nextFull = `${value.slice(0, block.start)}${toggledRaw}${value.slice(block.end)}`;
            props.onChange(nextFull);
          }}
        />
      </Pressable>
    );
  };

  const activeTypography = (kind: EditableBlockKind) => {
    if (kind === 'heading1')
      return {
        fontSize: theme.typography.base + 7,
        lineHeight: theme.typography.base + 15,
        fontWeight: '700' as const,
        color: c.text,
      };
    if (kind === 'heading2')
      return {
        fontSize: theme.typography.base + 5,
        lineHeight: theme.typography.base + 13,
        fontWeight: '700' as const,
        color: c.text,
      };
    if (kind === 'heading3')
      return {
        fontSize: theme.typography.base + 3,
        lineHeight: theme.typography.base + 11,
        fontWeight: '600' as const,
        color: c.text,
      };
    if (kind === 'code_or_table') return { fontSize: 13.5, lineHeight: 21, fontFamily: MONO_FONT, color: c.proseBody };
    return { fontSize: theme.typography.base + 0.5, lineHeight: theme.typography.base + 9.5, color: c.proseBody };
  };

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={[
        styles.canvasPad,
        props.isWide ? styles.wideCanvasPad : styles.phoneCanvasPad,
        props.bottomClearance ? { paddingBottom: props.bottomClearance } : null,
      ]}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
    >
      <View style={[styles.measureTrack, props.isWide ? styles.wideMeasure : null]}>
        {props.headerSlot}

        <View style={styles.blocksColumn}>
          {segments.before.map(renderInactiveBlock)}

          {segments.active ? (
            <View
              key="live-active-slot"
              style={isDocEmpty ? undefined : [styles.activeBlockRail, { borderLeftColor: c.accent }]}
            >
              <TextInput
                ref={activeInputRef}
                testID="projectEditor.text"
                multiline
                scrollEnabled={false}
                value={segments.active.raw}
                selection={localPendingSel}
                onFocus={() => props.onFocusStateChange?.(true)}
                onBlur={() => {
                  props.onFocusStateChange?.(false);
                  if (value.length > 0) {
                    activeSliceRef.current = null;
                    setActiveSlice(null);
                  }
                }}
                onChangeText={(nextRaw) => {
                  const start = segments.active!.start;
                  const prevEnd = segments.active!.end;
                  const nextFull = `${value.slice(0, start)}${nextRaw}${value.slice(prevEnd)}`;
                  const nextSlice = { start, end: start + nextRaw.length };
                  activeSliceRef.current = nextSlice;
                  setActiveSlice(nextSlice);
                  props.onChange(nextFull);
                }}
                onSelectionChange={(e: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
                  const sel = e.nativeEvent.selection;
                  const baseOffset = segments.active?.start ?? 0;
                  props.onGlobalSelectionChange({
                    start: baseOffset + sel.start,
                    end: baseOffset + sel.end,
                  });
                }}
                onContentSizeChange={(e: NativeSyntheticEvent<TextInputContentSizeChangeEventData>) => {
                  const nextH = Math.ceil(e.nativeEvent.contentSize.height) + 4;
                  const blockStart = segments.active?.start ?? 0;
                  if (Number.isFinite(nextH) && nextH > 0) {
                    setMeasuredBlock((prev) =>
                      prev && prev.start === blockStart && Math.abs(prev.height - nextH) <= 1
                        ? prev
                        : { start: blockStart, height: nextH },
                    );
                  }
                }}
                textAlignVertical="top"
                style={[
                  styles.framelessBlockInput,
                  activeTypography(segments.active.kind),
                  isDocEmpty
                    ? { minHeight: Math.max(240, measuredBlock?.start === 0 ? measuredBlock.height : 0) }
                    : measuredBlock?.start === segments.active.start
                      ? { minHeight: measuredBlock.height }
                      : null,
                ]}
              />
            </View>
          ) : null}

          {segments.after.map(renderInactiveBlock)}

          {/* Tail tap area below last block to continue writing effortlessly */}
          <Pressable
            testID="livePreview.tailAppendZone"
            onPress={() => {
              if (segments.active && segments.active.end === value.length) {
                activeInputRef.current?.focus();
                return;
              }
              const blocks = splitMarkdownIntoEditableBlocks(value);
              const last = blocks[blocks.length - 1];
              if (last) {
                activateBlock(last);
              } else {
                const zero = { start: 0, end: 0 };
                activeSliceRef.current = zero;
                setActiveSlice(zero);
                requestAnimationFrame(() => activeInputRef.current?.focus());
              }
            }}
            style={styles.tailZone}
          />
        </View>

        {props.footerSlot}
      </View>
    </ScrollView>
  );
}

/**
 * Frameless iPad Book-Spread Two-Column Split View (`Left: Monospace-Hybrid Source | Right: Live Preview`).
 * Eliminates the gray L2 box wrapper and nested double-scrollbars.
 */
export function MobileSplitMarkdownStage(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  sourceEditor: ReactNode;
  previewBody: string;
  bottomClearance?: number;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;

  return (
    <View style={[styles.splitRoot, { backgroundColor: c.background }]} testID="projectEditor.splitStage">
      <View style={styles.splitPane}>{props.sourceEditor}</View>
      <View style={[styles.splitDivider, { backgroundColor: c.border }]} />
      <ScrollView
        style={styles.splitPane}
        contentContainerStyle={[
          styles.splitPreviewContent,
          props.bottomClearance ? { paddingBottom: props.bottomClearance } : null,
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <RichMessageContent
          text={formatProjectWikiLinksForPreview(props.previewBody)}
          language={language}
          selectable={true}
          onResolveLocalImage={props.onResolveLocalImage}
          onOpenPdfCitation={props.onOpenPdfCitation}
          onOpenWikiLink={props.onOpenWikiLink}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  canvasPad: {
    flexGrow: 1,
  },
  wideCanvasPad: {
    paddingHorizontal: 36,
    paddingTop: 20,
    paddingBottom: 56,
  },
  phoneCanvasPad: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 40,
  },
  measureTrack: {
    width: '100%',
    gap: 12,
  },
  wideMeasure: {
    maxWidth: 740,
    alignSelf: 'center',
  },
  blocksColumn: {
    gap: 10,
  },
  inactiveBlock: {
    borderRadius: 8,
    paddingVertical: 2,
  },
  activeBlockRail: {
    borderLeftWidth: 2,
    paddingLeft: 10,
    paddingVertical: 2,
  },
  framelessBlockInput: {
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
  },
  tailZone: {
    minHeight: 72,
  },
  splitRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: 'row',
  },
  splitPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  splitDivider: {
    width: StyleSheet.hairlineWidth,
  },
  splitPreviewContent: {
    paddingHorizontal: 22,
    paddingTop: 18,
    paddingBottom: 48,
  },
});
