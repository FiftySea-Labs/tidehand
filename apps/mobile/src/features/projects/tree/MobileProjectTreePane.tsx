import { useState } from 'react';
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import type { MobileProjectFileEntry } from '../projectClient';
import { parentFolderBadgeLabel, resolveProjectEntryIcon, splitClickablePathSegments } from './projectPinnedDirsStore';
import type { MobileProjectTreeController } from './useMobileProjectTree';

function makeDirEntry(relPath: string, aiReadOnly: boolean): MobileProjectFileEntry {
  const name = relPath.split('/').pop() || relPath;
  return {
    name,
    relPath,
    kind: 'dir',
    ext: '',
    size: 0,
    mtimeMs: 0,
    tier: 'view_only',
    editable: false,
    aiReadOnly,
    pinned: true,
  };
}

function resolvePinnedDirAiReadOnly(
  dirPath: string,
  tree?: MobileProjectTreeController,
  immutableDirs?: readonly string[],
): boolean {
  if (
    immutableDirs?.some((imm) => {
      const clean = imm.replace(/^\/+|\/+$/g, '');
      return Boolean(clean) && (dirPath === clean || dirPath.startsWith(`${clean}/`));
    })
  ) {
    return true;
  }
  if (!tree) return false;
  if (tree.branches[dirPath]?.aiReadOnlyDir) return true;
  const slash = dirPath.lastIndexOf('/');
  const parent = slash > 0 ? dirPath.slice(0, slash) : '';
  const parentBranch = tree.branches[parent];
  if (parentBranch?.aiReadOnlyDir) return true;
  return Boolean(parentBranch?.entries.find((e) => e.relPath === dirPath)?.aiReadOnly);
}

interface TreeRowsProps {
  theme: MobileTheme;
  language: MobileLanguage;
  tree: MobileProjectTreeController;
  entries: readonly MobileProjectFileEntry[];
  depth: number;
  selectedRelPath?: string;
  canEdit: boolean;
  isOwner?: boolean;
  isExpanded: (relDir: string) => boolean;
  onToggleDir: (relDir: string) => void;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onEntryMenu?: (entry: MobileProjectFileEntry) => void;
  keyPrefix: string;
}

function MobileTreeBranchRows(props: TreeRowsProps) {
  const { theme, language, tree, entries, depth } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  return (
    <>
      {entries.map((entry) => {
        const isDir = entry.kind === 'dir';
        const expanded = isDir && props.isExpanded(entry.relPath);
        const selected = !isDir && props.selectedRelPath === entry.relPath;
        const childBranch = isDir ? tree.branches[entry.relPath] : undefined;
        const canMenu = Boolean(
          props.onEntryMenu && (isDir || (props.canEdit && (props.isOwner || !entry.aiReadOnly))),
        );

        return (
          <View key={`${props.keyPrefix}:${entry.relPath}`}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={isDir ? { expanded } : { selected }}
              testID={`projectTree.row.${props.keyPrefix}.${entry.relPath}`}
              onPress={() => {
                Keyboard.dismiss();
                if (isDir) props.onToggleDir(entry.relPath);
                else props.onSelectFile(entry);
              }}
              onLongPress={
                canMenu
                  ? () => {
                      Keyboard.dismiss();
                      props.onEntryMenu?.(entry);
                    }
                  : undefined
              }
              style={({ pressed }) => [
                styles.treeRow,
                {
                  paddingLeft: 6 + depth * 15,
                  backgroundColor: selected ? c.selected : pressed ? c.quiet : 'transparent',
                },
              ]}
            >
              {isDir ? (
                <Reicon name={expanded ? 'chevronDown' : 'chevronRight'} color={c.muted} size={12} boxSize={16} />
              ) : (
                <View style={styles.chevronSpacer} />
              )}
              <Reicon
                name={resolveProjectEntryIcon(entry)}
                color={selected ? c.text : c.textSecondary}
                size={15}
                boxSize={18}
              />
              <Text
                style={[styles.treeName, { color: c.text, fontWeight: selected ? '600' : '500' }]}
                numberOfLines={1}
              >
                {entry.name}
              </Text>
              {entry.aiReadOnly ? <Reicon name="shieldCheck" color={c.muted} size={12} boxSize={15} /> : null}
              {!isDir && typeof entry.wordCount === 'number' && entry.wordCount > 0 ? (
                <Text style={[styles.wordMeta, { color: c.muted }]}>{entry.wordCount.toLocaleString()}</Text>
              ) : null}
              {canMenu ? (
                <Pressable
                  hitSlop={6}
                  style={styles.moreBtn}
                  accessibilityRole="button"
                  accessibilityLabel={t('mobile.projects.entryActions', { name: entry.name })}
                  onPress={(e) => {
                    e.stopPropagation?.();
                    props.onEntryMenu?.(entry);
                  }}
                >
                  <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                </Pressable>
              ) : null}
            </Pressable>

            {isDir && expanded ? (
              childBranch?.loading && childBranch.entries.length === 0 ? (
                <View style={[styles.childStatus, { paddingLeft: 26 + depth * 15 }]}>
                  <ActivityIndicator size="small" color={c.muted} />
                </View>
              ) : childBranch && childBranch.entries.length === 0 ? (
                <Text style={[styles.childEmpty, { color: c.muted, paddingLeft: 26 + depth * 15 }]}>
                  {t('mobile.projects.emptyFolder')}
                </Text>
              ) : childBranch ? (
                <MobileTreeBranchRows
                  theme={theme}
                  language={language}
                  tree={tree}
                  entries={childBranch.entries}
                  depth={depth + 1}
                  selectedRelPath={props.selectedRelPath}
                  canEdit={props.canEdit}
                  isOwner={props.isOwner}
                  isExpanded={props.isExpanded}
                  onToggleDir={props.onToggleDir}
                  onSelectFile={props.onSelectFile}
                  onEntryMenu={props.onEntryMenu}
                  keyPrefix={props.keyPrefix}
                />
              ) : null
            ) : null}
          </View>
        );
      })}
    </>
  );
}

export function MobilePadProjectTreePane(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  tree: MobileProjectTreeController;
  rootEntries: readonly MobileProjectFileEntry[];
  pinnedFiles: readonly MobileProjectFileEntry[];
  immutableDirs?: readonly string[];
  selectedRelPath?: string;
  canEdit: boolean;
  isOwner?: boolean;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onEntryMenu?: (entry: MobileProjectFileEntry) => void;
}) {
  const { theme, language, tree, pinnedFiles } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const [pinnedOpen, setPinnedOpen] = useState(true);

  const pinnedDirs = tree.verifiedPinnedDirs;
  const totalPinned = pinnedDirs.length + pinnedFiles.length;

  return (
    <View style={styles.root}>
      {totalPinned > 0 ? (
        <View style={[styles.pinnedGroup, { borderBottomColor: c.border }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: pinnedOpen }}
            testID="projectTree.pinnedToggle"
            onPress={() => setPinnedOpen((v) => !v)}
            style={styles.sectionHeaderRow}
          >
            <View style={styles.sectionTitleLeft}>
              <Reicon name={pinnedOpen ? 'chevronDown' : 'chevronRight'} color={c.muted} size={12} boxSize={14} />
              <Text style={[styles.sectionLabel, { color: c.muted }]}>
                {`${t('mobile.projects.pinned')} (${totalPinned})`}
              </Text>
            </View>
          </Pressable>

          {pinnedOpen ? (
            <View style={styles.rowsWrap}>
              {pinnedDirs.map((dirPath) => {
                const aiReadOnly = resolvePinnedDirAiReadOnly(dirPath, tree, props.immutableDirs);
                const dirEntry = makeDirEntry(dirPath, aiReadOnly);
                const expanded = tree.isPinnedExpanded(dirPath);
                const parentHint = parentFolderBadgeLabel(dirPath);
                const branch = tree.branches[dirPath];

                return (
                  <View key={`pin-dir:${dirPath}`}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded }}
                      testID={`projectTree.pinnedDir.${dirPath}`}
                      onPress={() => {
                        Keyboard.dismiss();
                        tree.togglePinned(dirPath);
                      }}
                      onLongPress={props.onEntryMenu ? () => props.onEntryMenu?.(dirEntry) : undefined}
                      style={({ pressed }) => [
                        styles.treeRow,
                        { paddingLeft: 6, backgroundColor: pressed ? c.quiet : 'transparent' },
                      ]}
                    >
                      <Reicon name={expanded ? 'chevronDown' : 'chevronRight'} color={c.muted} size={12} boxSize={16} />
                      <Reicon name="folder" color={c.textSecondary} size={15} boxSize={18} />
                      <Text style={[styles.treeName, { color: c.text }]} numberOfLines={1}>
                        {dirEntry.name}
                      </Text>
                      {aiReadOnly ? <Reicon name="shieldCheck" color={c.muted} size={12} boxSize={15} /> : null}
                      {parentHint ? (
                        <View style={[styles.parentBadge, { backgroundColor: c.quiet }]}>
                          <Text style={[styles.parentBadgeText, { color: c.muted }]} numberOfLines={1}>
                            {parentHint}
                          </Text>
                        </View>
                      ) : null}
                      {props.onEntryMenu ? (
                        <Pressable
                          hitSlop={6}
                          style={styles.moreBtn}
                          accessibilityRole="button"
                          accessibilityLabel={t('mobile.projects.entryActions', { name: dirEntry.name })}
                          onPress={(e) => {
                            e.stopPropagation?.();
                            props.onEntryMenu?.(dirEntry);
                          }}
                        >
                          <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                        </Pressable>
                      ) : null}
                    </Pressable>

                    {expanded ? (
                      branch?.loading && branch.entries.length === 0 ? (
                        <View style={[styles.childStatus, { paddingLeft: 24 }]}>
                          <ActivityIndicator size="small" color={c.muted} />
                        </View>
                      ) : branch && branch.entries.length === 0 ? (
                        <Text style={[styles.childEmpty, { color: c.muted, paddingLeft: 24 }]}>
                          {t('mobile.projects.emptyFolder')}
                        </Text>
                      ) : branch ? (
                        <MobileTreeBranchRows
                          theme={theme}
                          language={language}
                          tree={tree}
                          entries={branch.entries}
                          depth={1}
                          selectedRelPath={props.selectedRelPath}
                          canEdit={props.canEdit}
                          isOwner={props.isOwner}
                          isExpanded={tree.isPinnedExpanded}
                          onToggleDir={tree.togglePinned}
                          onSelectFile={props.onSelectFile}
                          onEntryMenu={props.onEntryMenu}
                          keyPrefix={`pinned:${dirPath}`}
                        />
                      ) : null
                    ) : null}
                  </View>
                );
              })}

              {pinnedFiles.map((entry) => {
                const selected = props.selectedRelPath === entry.relPath;
                const parentHint = parentFolderBadgeLabel(entry.relPath);
                const canMenu = Boolean(props.onEntryMenu && props.canEdit && (props.isOwner || !entry.aiReadOnly));
                return (
                  <Pressable
                    key={`pin-file:${entry.relPath}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    testID={`projectTree.pinnedFile.${entry.relPath}`}
                    onPress={() => {
                      Keyboard.dismiss();
                      props.onSelectFile({ ...entry, pinned: true });
                    }}
                    onLongPress={canMenu ? () => props.onEntryMenu?.({ ...entry, pinned: true }) : undefined}
                    style={({ pressed }) => [
                      styles.treeRow,
                      {
                        paddingLeft: 6,
                        backgroundColor: selected ? c.selected : pressed ? c.quiet : 'transparent',
                      },
                    ]}
                  >
                    <View style={styles.chevronSpacer} />
                    <Reicon
                      name={resolveProjectEntryIcon(entry)}
                      color={selected ? c.text : c.textSecondary}
                      size={15}
                      boxSize={18}
                    />
                    <Text
                      style={[styles.treeName, { color: c.text, fontWeight: selected ? '600' : '500' }]}
                      numberOfLines={1}
                    >
                      {entry.name}
                    </Text>
                    {entry.aiReadOnly ? <Reicon name="shieldCheck" color={c.muted} size={12} boxSize={15} /> : null}
                    {parentHint ? (
                      <View style={[styles.parentBadge, { backgroundColor: c.quiet }]}>
                        <Text style={[styles.parentBadgeText, { color: c.muted }]} numberOfLines={1}>
                          {parentHint}
                        </Text>
                      </View>
                    ) : null}
                    {canMenu ? (
                      <Pressable
                        hitSlop={6}
                        style={styles.moreBtn}
                        accessibilityRole="button"
                        accessibilityLabel={t('mobile.projects.entryActions', { name: entry.name })}
                        onPress={(e) => {
                          e.stopPropagation?.();
                          props.onEntryMenu?.({ ...entry, pinned: true });
                        }}
                      >
                        <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                      </Pressable>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionLabel, { color: c.muted, paddingLeft: 4 }]}>
          {t('mobile.projects.allFilesSection')}
        </Text>
        {tree.hasAnyMainExpanded ? (
          <Pressable
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.collapseAllFolders')}
            testID="projectTree.collapseAll"
            onPress={tree.collapseAllMain}
            style={styles.collapseBtn}
          >
            <Reicon name="chevronUp" color={c.muted} size={13} boxSize={16} />
          </Pressable>
        ) : null}
      </View>

      {props.rootEntries.length === 0 ? (
        <Text style={[styles.emptyRoot, { color: c.muted }]}>{t('mobile.projects.emptyFolder')}</Text>
      ) : (
        <View style={styles.rowsWrap}>
          <MobileTreeBranchRows
            theme={theme}
            language={language}
            tree={tree}
            entries={props.rootEntries}
            depth={0}
            selectedRelPath={props.selectedRelPath}
            canEdit={props.canEdit}
            isOwner={props.isOwner}
            isExpanded={tree.isMainExpanded}
            onToggleDir={tree.toggleMain}
            onSelectFile={props.onSelectFile}
            onEntryMenu={props.onEntryMenu}
            keyPrefix="main"
          />
        </View>
      )}
    </View>
  );
}

/**
 * Phone-optimized per-segment clickable path bar + persistent collapsible Pinned section
 * so pinned folders and files remain 1-tap reachable even inside deep subfolders.
 */
export function MobilePhonePathAndPinnedHeader(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  relDir: string;
  pinnedDirs: readonly string[];
  pinnedFiles: readonly MobileProjectFileEntry[];
  immutableDirs?: readonly string[];
  selectedRelPath?: string;
  canEdit: boolean;
  isOwner?: boolean;
  onNavigateDir: (relDir: string) => void;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onEntryMenu?: (entry: MobileProjectFileEntry) => void;
}) {
  const { theme, language, relDir, pinnedDirs, pinnedFiles } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const segments = splitClickablePathSegments(relDir);
  const totalPinned = pinnedDirs.length + pinnedFiles.length;
  // At root, Pinned defaults open; inside subfolders, Pinned folds into a 1-line summary bar so files stay prominent.
  const [pinnedExpandedInSubdir, setPinnedExpandedInSubdir] = useState(false);
  const isPinnedOpen = relDir ? pinnedExpandedInSubdir : true;

  return (
    <View style={{ gap: 6 }}>
      {segments.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.phonePathScroll}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              Keyboard.dismiss();
              props.onNavigateDir('');
            }}
            style={[styles.phoneCrumbChip, { backgroundColor: c.quiet }]}
          >
            <Reicon name="folder" color={c.textSecondary} size={13} boxSize={16} />
            <Text style={[styles.phoneCrumbText, { color: c.textSecondary }]}>{t('mobile.projects.backToRoot')}</Text>
          </Pressable>
          {segments.map((seg, idx) => {
            const isLast = idx === segments.length - 1;
            return (
              <View key={seg.relDir} style={styles.phoneCrumbItem}>
                <Reicon name="chevronRight" color={c.muted} size={11} boxSize={14} />
                <Pressable
                  accessibilityRole="button"
                  disabled={isLast}
                  onPress={() => {
                    Keyboard.dismiss();
                    props.onNavigateDir(seg.relDir);
                  }}
                  style={[styles.phoneCrumbChip, isLast ? { backgroundColor: c.selected } : undefined]}
                >
                  <Text
                    style={[
                      styles.phoneCrumbText,
                      { color: isLast ? c.text : c.textSecondary, fontWeight: isLast ? '600' : '500' },
                    ]}
                    numberOfLines={1}
                  >
                    {seg.label}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </ScrollView>
      ) : null}

      {totalPinned > 0 ? (
        <View style={[styles.pinnedGroup, { borderBottomColor: c.border }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: isPinnedOpen }}
            onPress={() => {
              if (relDir) setPinnedExpandedInSubdir((v) => !v);
            }}
            style={styles.sectionHeaderRow}
          >
            <View style={styles.sectionTitleLeft}>
              {relDir ? (
                <Reicon name={isPinnedOpen ? 'chevronDown' : 'chevronRight'} color={c.muted} size={12} boxSize={14} />
              ) : null}
              <Text style={[styles.sectionLabel, { color: c.muted }]}>
                {`${t('mobile.projects.pinned')} (${totalPinned})`}
              </Text>
            </View>
          </Pressable>

          {isPinnedOpen ? (
            <View style={styles.rowsWrap}>
              {pinnedDirs.map((dirPath) => {
                const aiReadOnly = resolvePinnedDirAiReadOnly(dirPath, undefined, props.immutableDirs);
                const dirEntry = makeDirEntry(dirPath, aiReadOnly);
                const parentHint = parentFolderBadgeLabel(dirPath);
                const activeDir = relDir === dirPath;
                return (
                  <Pressable
                    key={`phone-pin-dir:${dirPath}`}
                    onPress={() => {
                      Keyboard.dismiss();
                      props.onNavigateDir(dirPath);
                    }}
                    onLongPress={props.onEntryMenu ? () => props.onEntryMenu?.(dirEntry) : undefined}
                    style={[styles.phonePinRow, { backgroundColor: activeDir ? c.selected : 'transparent' }]}
                  >
                    <Reicon name="folder" color={c.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.phonePinName, { color: c.text }]} numberOfLines={1}>
                      {dirEntry.name}
                    </Text>
                    {aiReadOnly ? <Reicon name="shieldCheck" color={c.muted} size={13} boxSize={16} /> : null}
                    {parentHint ? (
                      <View style={[styles.parentBadge, { backgroundColor: c.quiet }]}>
                        <Text style={[styles.parentBadgeText, { color: c.muted }]} numberOfLines={1}>
                          {parentHint}
                        </Text>
                      </View>
                    ) : null}
                    {props.onEntryMenu ? (
                      <Pressable
                        hitSlop={6}
                        style={styles.moreBtn}
                        onPress={(e) => {
                          e.stopPropagation?.();
                          props.onEntryMenu?.(dirEntry);
                        }}
                      >
                        <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                      </Pressable>
                    ) : null}
                  </Pressable>
                );
              })}

              {pinnedFiles.map((entry) => {
                const selected = props.selectedRelPath === entry.relPath;
                const parentHint = parentFolderBadgeLabel(entry.relPath);
                const canMenu = Boolean(props.onEntryMenu && props.canEdit && (props.isOwner || !entry.aiReadOnly));
                return (
                  <Pressable
                    key={`phone-pin-file:${entry.relPath}`}
                    onPress={() => {
                      Keyboard.dismiss();
                      props.onSelectFile({ ...entry, pinned: true });
                    }}
                    onLongPress={canMenu ? () => props.onEntryMenu?.({ ...entry, pinned: true }) : undefined}
                    style={[styles.phonePinRow, { backgroundColor: selected ? c.selected : 'transparent' }]}
                  >
                    <Reicon name={resolveProjectEntryIcon(entry)} color={c.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.phonePinName, { color: c.text }]} numberOfLines={1}>
                      {entry.name}
                    </Text>
                    {parentHint ? (
                      <View style={[styles.parentBadge, { backgroundColor: c.quiet }]}>
                        <Text style={[styles.parentBadgeText, { color: c.muted }]} numberOfLines={1}>
                          {parentHint}
                        </Text>
                      </View>
                    ) : null}
                    {canMenu ? (
                      <Pressable
                        hitSlop={6}
                        style={styles.moreBtn}
                        onPress={(e) => {
                          e.stopPropagation?.();
                          props.onEntryMenu?.({ ...entry, pinned: true });
                        }}
                      >
                        <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                      </Pressable>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 4 },
  pinnedGroup: {
    paddingBottom: 8,
    marginBottom: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 3,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 26,
    paddingHorizontal: 2,
  },
  sectionTitleLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  collapseBtn: {
    width: 26,
    height: 24,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowsWrap: {
    gap: 1,
  },
  treeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingRight: 4,
    paddingVertical: 4,
    borderRadius: 9,
  },
  chevronSpacer: {
    width: 16,
    height: 16,
  },
  treeName: {
    flex: 1,
    flexShrink: 1,
    fontSize: 13.5,
  },
  wordMeta: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  parentBadge: {
    maxWidth: 74,
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    borderRadius: 5,
  },
  parentBadgeText: {
    fontSize: 10.5,
    fontWeight: '500',
  },
  moreBtn: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  childStatus: {
    paddingVertical: 6,
    alignItems: 'flex-start',
  },
  childEmpty: {
    fontSize: 12,
    paddingVertical: 5,
  },
  emptyRoot: {
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 24,
  },
  phonePathScroll: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingVertical: 2,
  },
  phoneCrumbItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  phoneCrumbChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
    maxWidth: 160,
  },
  phoneCrumbText: {
    fontSize: 12.5,
  },
  phonePinRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 40,
    paddingLeft: 8,
    paddingRight: 4,
    borderRadius: 10,
  },
  phonePinName: {
    flex: 1,
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '500',
  },
});
