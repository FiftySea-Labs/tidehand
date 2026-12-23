import { useCallback } from 'react';
import { Alert } from 'react-native';
import type { MobileFlowSummary } from '../flows/flowStore';
import { tMobile, type MobileLanguage } from '../../i18n';

/**
 * Extracts project capture, flow start, automation approval, and schedule trigger
 * handlers out of `ProjectDetailScreen` to keep the route file cohesive and <= 1200 lines.
 */
export function useProjectDetailOperations(params: {
  projectId: string | undefined;
  language: MobileLanguage;
  projectFlows: readonly MobileFlowSummary[];
  captureSheet: { title: string; targetDir: string; text: string } | null;
  setCaptureSheet: (next: { title: string; targetDir: string; text: string } | null) => void;
  setRunInputFlow: (next: MobileFlowSummary | null) => void;
  createProjectEntry: (input: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    initialContent?: string;
  }) => Promise<unknown>;
  approveProjectAutomation: (input: { projectId: string; key: string; sha256: string }) => Promise<unknown>;
  runScheduleNow: (scheduleId: string, expectedVersion?: number) => Promise<unknown>;
  startFlow: (flowId: string, payload: Record<string, unknown>) => Promise<unknown>;
  refreshDir: () => Promise<void>;
  refreshMetadata: () => Promise<void>;
}) {
  const {
    projectId,
    language,
    projectFlows,
    captureSheet,
    setCaptureSheet,
    setRunInputFlow,
    createProjectEntry,
    approveProjectAutomation,
    runScheduleNow,
    startFlow,
    refreshDir,
    refreshMetadata,
  } = params;

  const handleRunProjectFlow = useCallback(
    async (fid: string) => {
      const targetFlow = projectFlows.find((f) => f.id === fid);
      if (targetFlow && ((targetFlow.inputFields?.length ?? 0) > 0 || targetFlow.cachedHasInputs)) {
        setRunInputFlow(targetFlow);
        return;
      }
      await startFlow(fid, {});
    },
    [projectFlows, setRunInputFlow, startFlow],
  );

  const submitCapture = useCallback(async () => {
    if (!projectId || !captureSheet) return;
    const text = captureSheet.text.trim();
    if (!text) return;
    setCaptureSheet(null);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    try {
      await createProjectEntry({
        projectId,
        parentRelDir: captureSheet.targetDir,
        name: `capture-${stamp}.md`,
        kind: 'md',
        initialContent: `# Capture ${stamp}\n\n${text}\n`,
      });
      await refreshDir();
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
    }
  }, [captureSheet, createProjectEntry, language, projectId, refreshDir, setCaptureSheet]);

  const handleApproveAutomation = useCallback(
    async (key: string, sha256: string) => {
      if (!projectId) return;
      try {
        await approveProjectAutomation({ projectId, key, sha256 });
        await refreshMetadata();
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [approveProjectAutomation, language, projectId, refreshMetadata],
  );

  const handleRunScheduleNow = useCallback(
    async (scheduleId: string, expectedVersion?: number) => {
      try {
        await runScheduleNow(scheduleId, expectedVersion);
        await refreshMetadata();
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      }
    },
    [language, refreshMetadata, runScheduleNow],
  );

  return {
    handleRunProjectFlow,
    submitCapture,
    handleApproveAutomation,
    handleRunScheduleNow,
  };
}
