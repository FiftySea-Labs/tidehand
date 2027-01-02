import { type ReactNode, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { clampDualDocRatio } from './layout/projectPadLayoutGeometry';
import {
  PAD_DUAL_DOC_DEFAULT_RATIO,
  PAD_DUAL_DOC_MAX_RATIO,
  PAD_DUAL_DOC_MIN_RATIO,
} from './layout/projectPadLayoutTypes';
import { ProjectPaneResizer } from './layout/ProjectPaneResizer';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';
import { MobileProjectSecondaryDocPane } from './workbench/MobileProjectSecondaryDocPane';

export function MobileProjectDocStageSplitBody(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  cacheFence?: ProjectCacheSecurityFence | null;
  secondaryRelPath?: string | null;
  canDualDocSplit?: boolean;
  dualDocRatio?: number;
  isOnline: boolean;
  supportsV2: boolean;
  supportsV9: boolean;
  fsRevision?: unknown;
  primaryBody: ReactNode;
  contextRailNode?: ReactNode;
  onChangeDualDocRatio?: (nextRatio: number) => void;
  onFocusSecondaryInMain?: (relPath: string) => void;
  onCloseSecondary?: () => void;
  onOpenWikiLink?: (target: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onDownloadProjectPdf?: (relPath: string, onProgress: (pct: number) => void) => Promise<{ localUri: string }>;
}) {
  const [stageWidth, setStageWidth] = useState(0);
  const showDual = Boolean(props.canDualDocSplit && props.projectId && props.secondaryRelPath);
  const ratio = clampDualDocRatio(props.dualDocRatio ?? PAD_DUAL_DOC_DEFAULT_RATIO);

  const primaryPx = stageWidth > 0 ? Math.round(stageWidth * ratio) : 480;
  const minPx = stageWidth > 0 ? Math.round(stageWidth * PAD_DUAL_DOC_MIN_RATIO) : 280;
  const maxPx = stageWidth > 0 ? Math.round(stageWidth * PAD_DUAL_DOC_MAX_RATIO) : 680;
  const defPx = stageWidth > 0 ? Math.round(stageWidth * PAD_DUAL_DOC_DEFAULT_RATIO) : 480;

  return (
    <View
      style={styles.row}
      onLayout={(e) => {
        const w = Math.round(e.nativeEvent.layout.width);
        if (w > 0 && Math.abs(w - stageWidth) > 4) setStageWidth(w);
      }}
    >
      <View style={showDual && stageWidth > 0 ? { width: primaryPx } : styles.primaryFlex}>{props.primaryBody}</View>

      {showDual && props.projectId && props.secondaryRelPath ? (
        <>
          <ProjectPaneResizer
            theme={props.theme}
            value={primaryPx}
            defaultValue={defPx}
            min={minPx}
            max={maxPx}
            side="left"
            accessibilityLabel={tMobile(props.language, 'mobile.projects.resizePaneLabel')}
            testID="projectViewer.dualDocResizer"
            onResize={(px) => {
              if (stageWidth > 0) {
                props.onChangeDualDocRatio?.(clampDualDocRatio(px / stageWidth));
              }
            }}
            onReset={() => props.onChangeDualDocRatio?.(PAD_DUAL_DOC_DEFAULT_RATIO)}
          />
          <MobileProjectSecondaryDocPane
            theme={props.theme}
            language={props.language}
            projectId={props.projectId}
            cacheFence={props.cacheFence}
            relPath={props.secondaryRelPath}
            isOnline={props.isOnline}
            supportsV2={props.supportsV2}
            supportsV9={props.supportsV9}
            fsRevision={props.fsRevision}
            onFocusInMain={(rel) => props.onFocusSecondaryInMain?.(rel)}
            onClose={() => props.onCloseSecondary?.()}
            onOpenWikiLink={props.onOpenWikiLink}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onDownloadProjectPdf={props.onDownloadProjectPdf}
          />
        </>
      ) : null}

      {props.contextRailNode}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    flexDirection: 'row',
  },
  primaryFlex: {
    flex: 1,
    minWidth: 0,
  },
});
