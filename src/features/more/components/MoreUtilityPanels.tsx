import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Bug, DatabaseBackup, Download, History, RotateCcw, Server, Settings, Star, Users } from 'lucide-react-native';
import type { LibraryTab } from '@/domain/forum/feed';
import type { ReaderSettings } from '@/domain/reader/readerData';
import {
  readerStorageRestartMessage,
  type ReaderSettingsUpdate,
  type ReaderStatus
} from '@/domain/reader/readerRecordState';
import { SettingsAction } from './SettingsControls';
import { ExpandablePanel, MenuButton } from '@/ui/controls/ExpandableControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createMoreScreenStyles } from '../styles';
import type { DocumentOperation } from '../useDocumentOperation';
import { AppearancePanel } from './AppearancePanel';
import { ContentSourcesPanel } from './ContentSourcesPanel';

function appearanceSummary(settings: ReaderSettings) {
  const themeLabel = settings.theme === 'dark' ? '深色' : '浅色';
  const interfaceSize = Math.round((settings.uiFontScale ?? 1) * 100);
  const readingSize = Math.round(settings.fontScale * 100);
  if ((settings.uiFontScale ?? 1) > 1.25) {
    return `${themeLabel}\u2002界面${interfaceSize}%\u2002阅读${readingSize}%`;
  }
  return `${themeLabel} ·\u00A0界\u2060面\u00A0${interfaceSize}% ·\u00A0阅\u2060读\u00A0${readingSize}%`;
}

export type MoreUtilityCapabilities = {
  library: {
    open: (tab?: LibraryTab) => void;
  };
  backup: {
    readerStatus: ReaderStatus;
    operation: DocumentOperation;
    exportFile: () => void;
    importFile: () => void;
  };
  diagnostics: {
    busy: boolean;
    exportLog: () => void;
  };
  proxy: {
    summary: string;
    open: () => void;
  };
  settings: {
    value: ReaderSettings;
    visible: boolean;
    changeVisible: (value: boolean) => void;
    update: (patch: ReaderSettingsUpdate) => void;
  };
};

export function MoreUtilityPanels({
  runtime,
  contentSourcesExpanded,
  onContentSourcesExpandedChange
}: {
  runtime: MoreUtilityCapabilities;
  contentSourcesExpanded: boolean;
  onContentSourcesExpandedChange: (expanded: boolean) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  const [backupExpanded, setBackupExpanded] = useState(false);
  const { operation, readerStatus } = runtime.backup;
  const backupBusy = operation !== 'idle';
  const updateSettings = runtime.settings.update;

  return (
    <>
      <View testID="more-library-row" style={styles.libraryShortcuts}>
        {(
          [
            { tab: 'favorites', label: '收藏', icon: Star },
            { tab: 'users', label: '关注', icon: Users },
            { tab: 'history', label: '历史', icon: History }
          ] satisfies { tab: LibraryTab; label: string; icon: typeof Star }[]
        ).map(({ tab, label, icon: Icon }) => (
          <Pressable
            key={tab}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityHint={
              tab === 'users' ? '查看本机关注的用户' : tab === 'history' ? '查看浏览历史' : '查看本机收藏的帖子'
            }
            style={({ pressed }) => [styles.libraryShortcut, pressed && styles.shortcutPressed]}
            onPress={() => runtime.library.open(tab)}
          >
            <Icon size={19} color={theme.dark ? theme.primary : theme.primaryStrong} strokeWidth={1.8} />
            <Text style={styles.libraryShortcutLabel}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <View>
        <ContentSourcesPanel
          expanded={contentSourcesExpanded}
          reorderable={readerStatus === 'ready'}
          preferences={runtime.settings.value.contentSources}
          onChange={updateSettings}
          onExpandedChange={onContentSourcesExpandedChange}
        />
        <ExpandablePanel
          quiet
          testID="more-appearance"
          title="外观"
          meta={appearanceSummary(runtime.settings.value)}
          icon={Settings}
          expanded={runtime.settings.visible}
          onExpandedChange={runtime.settings.changeVisible}
        >
          <AppearancePanel
            settings={runtime.settings.value}
            showSettingsPanel={runtime.settings.visible}
            styles={styles}
            theme={theme}
            onUpdateSettings={runtime.settings.update}
          />
        </ExpandablePanel>
        <View style={styles.groupList}>
          <MenuButton
            quiet
            testID="more-proxy"
            icon={Server}
            label="网络设置"
            value={runtime.proxy.summary}
            onPress={runtime.proxy.open}
          />
        </View>
        <View style={styles.groupList}>
          <MenuButton
            quiet
            testID="more-diagnostics"
            accessibilityLabel={runtime.diagnostics.busy ? '问题诊断，正在生成' : '问题诊断'}
            icon={Bug}
            label="问题诊断"
            value={runtime.diagnostics.busy ? '正在生成' : ''}
            busy={runtime.diagnostics.busy}
            onPress={runtime.diagnostics.exportLog}
          />
        </View>
        {readerStatus === 'restart-required' ? (
          <Text accessibilityRole="alert" style={styles.meta}>
            {readerStorageRestartMessage}来源访问已暂停。
          </Text>
        ) : readerStatus === 'recovery' ? (
          <Text accessibilityRole="alert" style={styles.meta}>
            本机资料读取失败，来源访问已暂停。请选择备份文件恢复。恢复会合并备份和仍可读取的收藏、关注、历史及删除记录。备份中明确保存的设置会覆盖对应本机设置，账号凭据和通知开关仍保存在设备上。
          </Text>
        ) : null}
        <ExpandablePanel
          quiet
          testID="more-backup"
          title="备份 / 恢复"
          meta={!backupExpanded && backupBusy ? (operation === 'import' ? '恢复中' : '导出中') : undefined}
          icon={DatabaseBackup}
          expanded={backupExpanded}
          onExpandedChange={setBackupExpanded}
        >
          <View style={styles.backupActions}>
            {readerStatus !== 'recovery' ? (
              <Text style={styles.meta}>
                恢复会合并收藏、关注、历史和删除记录。备份中明确保存的设置会覆盖对应本机设置，账号凭据和通知开关保持原值。
              </Text>
            ) : null}
            <View style={styles.backupButtons}>
              <View style={styles.backupButton}>
                <SettingsAction
                  tone="primary"
                  testID="more-backup-export"
                  icon={Download}
                  label={operation === 'export' ? '导出中' : '导出备份文件'}
                  loading={operation === 'export'}
                  disabled={backupBusy || readerStatus !== 'ready'}
                  onPress={runtime.backup.exportFile}
                />
              </View>
              <View style={styles.backupButton}>
                <SettingsAction
                  testID="more-backup-import"
                  icon={RotateCcw}
                  label={operation === 'import' ? '恢复中' : '选择备份文件恢复'}
                  loading={operation === 'import'}
                  disabled={backupBusy || readerStatus === 'loading' || readerStatus === 'restart-required'}
                  onPress={runtime.backup.importFile}
                />
              </View>
            </View>
          </View>
        </ExpandablePanel>
      </View>
    </>
  );
}
