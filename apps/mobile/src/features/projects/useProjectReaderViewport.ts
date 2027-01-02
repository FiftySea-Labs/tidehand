import { useLocalSearchParams } from 'expo-router';
import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import type { ScrollView } from 'react-native';
import { useKeyboardHeight } from '../../components/KeyboardAwareBottomSheet';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileProjectFileReadResult } from './projectClient';
import { readingBlock } from './projectReadingAnchor';

export function useProjectReaderViewport(
  file: MobileProjectFileReadResult,
  language: MobileLanguage,
  prose: string,
  editing: boolean,
) {
  const resume = useLocalSearchParams<{ file?: string; readingLine?: string; readingVersion?: string }>();
  const reader = useRef<ScrollView | null>(null);
  const progress = useRef(0);
  const lineOffset = useCallback(
    (y: number) => reader.current?.scrollTo({ y: Math.max(0, y - 48), animated: true }),
    [],
  );
  const requested = Number(resume.readingLine);
  const match =
    !!resume.readingVersion && resume.file === file.relPath && Number.isSafeInteger(requested) && requested >= 1;
  const same = match && file.sha256 === resume.readingVersion;
  const target = useMemo(
    () => (same ? readingBlock(prose, file.content ?? '', requested) : undefined),
    [same, prose, file.content, requested],
  );
  const stopped = useRef(false);
  const anchor = useRef({ root: 0, y: undefined as number | undefined, height: 0 });
  const frame = useRef<number | undefined>(undefined);
  const keyboard = useKeyboardHeight(editing);
  const [height, setHeight] = useState(0);
  const cancel = useCallback(() => {
    stopped.current = true;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
  }, []);
  useEffect(() => {
    if (editing) cancel();
  }, [editing, cancel]);
  useEffect(() => {
    if (match && !same) {
      cancel();
      mobileToast.info(tMobile(language, 'mobile.projects.handoffChanged'));
    }
  }, [match, same, language, cancel]);
  useEffect(() => cancel, [cancel]);
  const schedule = useCallback(() => {
    if (!same || stopped.current || editing) return;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      if (stopped.current || !reader.current) return;
      const { root, y, height } = anchor.current;
      const ratio = Math.min(1, (requested - 1) / Math.max(1, (file.content ?? '').split('\n').length - 1));
      const top = y !== undefined ? Math.max(0, root + y - 12) : ratio * height;
      if (top > 0) reader.current.scrollTo({ y: top, animated: false });
    });
  }, [same, editing, requested, file.content]);
  const onRootLayout = useCallback(
    (y: number) => {
      anchor.current.root = y;
      schedule();
    },
    [schedule],
  );
  const onHeadingLayout = useCallback(
    (index: number, y: number) => {
      if (index === target) {
        anchor.current.y = y;
        schedule();
      }
    },
    [schedule, target],
  );
  const onContentSizeChange = useCallback(
    (_: number, height: number) => {
      anchor.current.height = height;
      schedule();
    },
    [schedule],
  );
  const scrollToRatio = useCallback((ratio: number) => {
    const totalH = anchor.current.height;
    if (!reader.current || totalH <= 0) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    reader.current.scrollTo({ y: Math.max(0, Math.round(clamped * totalH) - 24), animated: true });
  }, []);
  return {
    height,
    setHeight,
    lineOffset,
    scrollToRatio,
    reader,
    progress,
    cancel,
    onContentSizeChange,
    keyboard,
    headings: same && target !== undefined ? { onRootLayout, onHeadingLayout } : {},
  };
}
