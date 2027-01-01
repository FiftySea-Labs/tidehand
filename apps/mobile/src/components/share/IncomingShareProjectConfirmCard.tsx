import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { MobileProjectIdentityBadge } from '../../features/projects/MobileProjectPrimitives';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';

/**
 * Elevated L3 confirmation card for direct project drops from `/incoming-share`.
 */
export const IncomingShareProjectConfirmCard = React.memo(function IncomingShareProjectConfirmCard(props: {
  project: MobileProjectSummary;
  leadBot?: MobileBotSummary;
  destinationLabel: string;
  hasFiles: boolean;
  canAskLeadBot: boolean;
  dropNote: string;
  appendDaily: boolean;
  askLeadBot: boolean;
  submitting: boolean;
  uploadProgress: { current: number; total: number; percent: number } | null;
  language: MobileLanguage;
  theme: MobileTheme;
  onChangeTarget: () => void;
  onChangeDropNote: (value: string) => void;
  onChangeAppendDaily: (value: boolean) => void;
  onChangeAskLeadBot: (value: boolean) => void;
  onConfirm: () => void;
}) {
  const {
    project,
    leadBot,
    destinationLabel,
    hasFiles,
    canAskLeadBot,
    dropNote,
    appendDaily,
    askLeadBot,
    submitting,
    uploadProgress,
    language,
    theme,
    onChangeTarget,
    onChangeDropNote,
    onChangeAppendDaily,
    onChangeAskLeadBot,
    onConfirm,
  } = props;

  const canAppendDaily = !hasFiles && project.dailyNoteEnabled !== false;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surfaceL3,
          borderColor: theme.colors.fieldBorder,
        },
      ]}
      testID="incomingShare.projectConfirm"
    >
      <View style={styles.header}>
        <MobileProjectIdentityBadge
          theme={theme}
          projectId={project.id}
          icon={project.icon}
          color={project.color}
          templateId={project.templateId}
          leadBot={leadBot}
          size="md"
        />
        <View style={styles.headerMeta}>
          <Text style={[styles.projectName, { color: theme.colors.text }]} numberOfLines={1}>
            {project.name}
          </Text>
          <Text style={[styles.destLabel, { color: theme.colors.muted }]} numberOfLines={1}>
            {destinationLabel}
          </Text>
        </View>
        {!submitting ? (
          <Pressable
            onPress={onChangeTarget}
            accessibilityRole="button"
            testID="incomingShare.changeProject"
            style={({ pressed }) => [
              styles.changeBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.selected : 'transparent',
              },
            ]}
          >
            <Text style={[styles.changeLabel, { color: theme.colors.textSecondary }]}>
              {tMobile(language, 'mobile.projects.shareChangeTarget')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <TextInput
        value={dropNote}
        onChangeText={onChangeDropNote}
        editable={!submitting}
        placeholder={tMobile(language, 'mobile.projects.shareDropNotePlaceholder')}
        placeholderTextColor={theme.colors.muted}
        style={[
          styles.noteInput,
          {
            backgroundColor: theme.colors.surfaceL2,
            borderColor: theme.colors.fieldBorder,
            color: theme.colors.text,
          },
        ]}
      />

      {canAppendDaily ? (
        <View style={styles.toggleRow}>
          <Text style={[styles.toggleLabel, { color: theme.colors.textSecondary }]}>
            {tMobile(language, 'mobile.projects.shareAppendDaily')}
          </Text>
          <Switch
            value={appendDaily}
            onValueChange={onChangeAppendDaily}
            disabled={submitting}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
          />
        </View>
      ) : null}

      {canAskLeadBot && !(canAppendDaily && appendDaily) ? (
        <View style={styles.toggleRow}>
          <Text style={[styles.toggleLabel, { color: theme.colors.textSecondary }]}>
            {tMobile(language, 'mobile.projects.shareAskLeadBot')}
          </Text>
          <Switch
            value={askLeadBot}
            onValueChange={onChangeAskLeadBot}
            disabled={submitting}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
          />
        </View>
      ) : null}

      {uploadProgress ? (
        <View style={styles.progressWrap} testID="incomingShare.progress">
          <Text style={[styles.progressText, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.shareSavingProgress', {
              current: uploadProgress.current,
              total: uploadProgress.total,
              percent: uploadProgress.percent,
            })}
          </Text>
          <View style={[styles.progressTrack, { backgroundColor: theme.colors.quiet }]}>
            <View
              style={[
                styles.progressFill,
                {
                  backgroundColor: theme.colors.accent,
                  width: `${Math.max(4, Math.min(100, uploadProgress.percent))}%`,
                },
              ]}
            />
          </View>
        </View>
      ) : null}

      <Pressable
        disabled={submitting}
        onPress={onConfirm}
        accessibilityRole="button"
        style={({ pressed }) => [
          styles.primaryCta,
          {
            backgroundColor: theme.colors.ctaNeutral,
            opacity: submitting ? 0.5 : pressed ? 0.86 : 1,
          },
        ]}
        testID="incomingShare.confirmProjectDrop"
      >
        {submitting ? (
          <ActivityIndicator size="small" color={theme.colors.onCtaNeutral} />
        ) : (
          <Text style={[styles.primaryCtaLabel, { color: theme.colors.onCtaNeutral }]}>
            {tMobile(language, 'mobile.projects.shareSaveToProject')}
          </Text>
        )}
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 20,
    borderCurve: 'continuous',
    padding: 16,
    gap: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  headerMeta: {
    flex: 1,
    minWidth: 0,
  },
  projectName: {
    fontSize: 15,
    fontWeight: '600',
  },
  destLabel: {
    fontSize: 12.5,
    marginTop: 2,
  },
  changeBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  changeLabel: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  noteInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    borderCurve: 'continuous',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  toggleLabel: {
    fontSize: 13.5,
    flex: 1,
  },
  progressWrap: {
    gap: 6,
  },
  progressText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  progressTrack: {
    height: 4,
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressFill: {
    height: 4,
    borderRadius: 999,
  },
  primaryCta: {
    height: 44,
    borderRadius: 12,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  primaryCtaLabel: {
    fontSize: 14.5,
    fontWeight: '600',
  },
});
