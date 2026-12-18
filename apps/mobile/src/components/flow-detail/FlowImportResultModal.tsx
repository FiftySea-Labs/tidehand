import { useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import type { MobileFlowSummary } from '../../features/flows/flowStore';
import { normalizeDocumentPickerError } from '../../features/media/pickerHelpers';
import { createModalTransitionController } from '../../features/ui/modalTransition';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';

export interface MobileFlowImportResultState {
  flow: MobileFlowSummary;
  pausedByDefault: boolean;
  warnings: string[];
}

/**
 * Opens the system document picker for a `.flow.json` file, reads UTF-8 text,
 * and parses it as a JSON object ready for `flows.importFile`.
 * Returns `null` when the user cancels; throws an Error with a localized message on invalid JSON.
 */
export async function pickAndParseFlowImportJson(
  language: MobileLanguage,
): Promise<{ payload: Record<string, unknown>; fileName?: string } | null> {
  let picked: DocumentPicker.DocumentPickerResult;
  try {
    picked = await DocumentPicker.getDocumentAsync({
      type: ['application/json', 'text/plain', '*/*'],
      copyToCacheDirectory: true,
      multiple: false,
    });
  } catch (err) {
    throw normalizeDocumentPickerError(err);
  }
  if (picked.canceled || !picked.assets?.length) return null;
  const asset = picked.assets[0]!;
  const raw = await FileSystem.readAsStringAsync(asset.uri, {
    encoding: FileSystem.EncodingType.UTF8,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(tMobile(language, 'mobile.flows.importFlowInvalidJson'));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(tMobile(language, 'mobile.flows.importFlowInvalidJson'));
  }
  return {
    payload: parsed as Record<string, unknown>,
    fileName: asset.name,
  };
}

/**
 * Confirmation & safety-warning sheet shown after importing a `.flow.json` file.
 */
export function FlowImportResultModal(props: {
  result: MobileFlowImportResultState | null;
  language: MobileLanguage;
  onOpenFlow: (flowId: string) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const result = props.result;
  const transitionRef = useRef(createModalTransitionController());
  return (
    <KeyboardAwareBottomSheet
      visible={Boolean(result)}
      onClose={props.onClose}
      onDismiss={() => transitionRef.current.notifyDismissed()}
      maxHeightRatio={0.7}
    >
      <View style={[styles.head, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }} numberOfLines={1}>
          {tMobile(props.language, 'mobile.flows.importFlowSuccessTitle')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      {result ? (
        <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>{result.flow.name}</Text>
          {result.pausedByDefault ? (
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 18 }}>
              {tMobile(props.language, 'mobile.flows.importFlowPausedNote')}
            </Text>
          ) : null}
          {result.warnings.length > 0 ? (
            <View
              style={[
                styles.warnBox,
                {
                  backgroundColor: theme.colors.surfaceL2,
                  borderColor: theme.colors.border,
                  borderLeftColor: theme.colors.warning,
                },
              ]}
            >
              {result.warnings.map((w, idx) => (
                <Text
                  key={`${idx}-${w.slice(0, 16)}`}
                  style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}
                >
                  • {w}
                </Text>
              ))}
            </View>
          ) : null}
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
            <Pressable
              onPress={props.onClose}
              style={[styles.btn, { flex: 1, backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
                {tMobile(props.language, 'common.action.close')}
              </Text>
            </Pressable>
            <Pressable
              testID="flowImport.openBtn"
              onPress={() => {
                const targetId = result.flow.id;
                transitionRef.current.scheduleAfterDismiss(() => props.onOpenFlow(targetId));
                props.onClose();
              }}
              style={[
                styles.btn,
                { flex: 1, backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral },
              ]}
            >
              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.importFlowOpen')}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  warnBox: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 2,
    padding: 12,
    gap: 6,
  },
  btn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
