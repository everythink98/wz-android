import { recordUserInteraction } from '@/platform/network/userPresence';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, type TextInputInstance, View } from 'react-native';
import { Activity, CalendarCheck, Check, Dices, Image } from 'lucide-react-native';
import { Menu } from 'react-native-paper';
import type { NodeSeekAttendanceBoard, NodeSeekCheckInState } from '@/domain/forum/accountData';
import { AppTextInput } from '@/ui/controls/InputControls';
import { DisclosureChevron, ExpandableContent } from '@/ui/controls/ExpandableControls';
import type { ReaderTheme } from '@/ui/theme/tokens';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { MoreScreenStyles } from '../styles';
import { createSettingsStyles } from '../settingsStyles';
import { useCloseOnBack } from '../useCloseOnBack';
import { SettingsAction, SiteSettingRow } from './SettingsControls';

function createAttendanceStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    section: { gap: 4, paddingVertical: 6 },
    statusRow: { alignItems: 'center', flexDirection: 'row', gap: 6, minHeight: 24 },
    status: { flex: 1, minWidth: 0 },
    signed: { color: theme.ink },
    actions: { flexDirection: 'row', gap: 8 }
  });
}

type DisclosureState = 'unopened' | 'expanded' | 'collapsed';

export function NodeSeekServicesPanel({
  active = true,
  apiKeyAuthorized,
  apiKeyBusy,
  apiKeySaved,
  recoveryThreshold,
  theme,
  onAuthorizeApiKey,
  onClearApiKey,
  onRecoveryThresholdChange,
  onSaveApiKey
}: {
  active?: boolean;
  apiKeyAuthorized: boolean;
  apiKeyBusy: boolean;
  apiKeySaved: boolean;
  recoveryThreshold: number;
  theme: ReaderTheme;
  onAuthorizeApiKey: () => void;
  onClearApiKey: () => void;
  onRecoveryThresholdChange: (value: number) => void;
  onSaveApiKey: (value: string) => Promise<boolean>;
}) {
  const [expansion, setExpansion] = useState<DisclosureState>('unopened');
  const [manualExpansion, setManualExpansion] = useState<DisclosureState>('unopened');
  const [thresholdMenuOpen, setThresholdMenuOpen] = useState(false);
  const [draft, setDraft] = useState({ value: '' });
  const keyInput = useRef<TextInputInstance>(null);
  const { styles: settingStyles } = useReaderThemeStyles(createSettingsStyles);
  const expanded = expansion === 'expanded';
  const manualEntry = manualExpansion === 'expanded';
  const authorization = apiKeyAuthorized ? '已授权' : '未授权';
  const authorizeLabel = apiKeyAuthorized ? '重新授权' : apiKeySaved ? '恢复授权' : '获取授权';
  const openThresholdMenu = () => {
    keyInput.current?.blur();
    setThresholdMenuOpen(true);
  };
  const thresholdValue = (
    <View style={settingStyles.trailing}>
      <Text style={[settingStyles.value, settingStyles.actionValue]}>{recoveryThreshold} 次</Text>
      <DisclosureChevron
        expanded={thresholdMenuOpen}
        color={thresholdMenuOpen ? settingStyles.accent.color : theme.muted}
        size={18}
      />
    </View>
  );

  // Paper's dismiss listener does not consume Android Back.
  useCloseOnBack(active && thresholdMenuOpen, setThresholdMenuOpen);

  useEffect(() => {
    if (!active) {
      keyInput.current?.blur();
      setExpansion('unopened');
      setManualExpansion('unopened');
      setThresholdMenuOpen(false);
      setDraft({ value: '' });
    }
  }, [active]);

  return (
    <>
      <SiteSettingRow
        label="读取通道自愈阈值"
        icon={Activity}
        accessibilityHint={`当前 ${recoveryThreshold} 次，点按选择`}
        expanded={thresholdMenuOpen}
        onPress={openThresholdMenu}
      >
        {thresholdMenuOpen ? (
          <Menu
            visible
            onDismiss={() => setThresholdMenuOpen(false)}
            anchorPosition="bottom"
            statusBarHeight={0}
            overlayAccessibilityLabel="关闭次数选择"
            contentStyle={settingStyles.menu}
            anchor={thresholdValue}
          >
            {[1, 2, 3, 4, 5].map((value) => (
              <Menu.Item
                key={value}
                title={`${value} 次`}
                accessibilityLabel={`${value} 次`}
                accessibilityState={{ selected: value === recoveryThreshold }}
                trailingIcon={
                  value === recoveryThreshold ? () => <Check color={settingStyles.accent.color} size={18} /> : undefined
                }
                style={value === recoveryThreshold ? settingStyles.menuSelected : undefined}
                titleStyle={[settingStyles.title, value === recoveryThreshold && settingStyles.accent]}
                onPress={() => {
                  recordUserInteraction();
                  setThresholdMenuOpen(false);
                  onRecoveryThresholdChange(value);
                }}
              />
            ))}
          </Menu>
        ) : (
          thresholdValue
        )}
      </SiteSettingRow>
      <SiteSettingRow
        label="NodeImage 授权"
        icon={Image}
        value={authorization}
        accessibilityLabel={`NodeImage 授权，${authorization}`}
        expanded={expanded}
        onPress={() => {
          setExpansion((value) => (value === 'expanded' ? 'collapsed' : 'expanded'));
          if (expanded) {
            keyInput.current?.blur();
            setManualExpansion((value) => (value === 'unopened' ? value : 'collapsed'));
            setDraft({ value: '' });
          }
        }}
      />
      {expansion !== 'unopened' ? (
        <ExpandableContent expanded={expanded} style={settingStyles.section}>
          <View style={settingStyles.actions}>
            <SettingsAction
              grow
              tone="primary"
              label={apiKeyBusy ? '授权中' : authorizeLabel}
              accessibilityLabel="获取 / 恢复授权"
              loading={apiKeyBusy}
              onPress={onAuthorizeApiKey}
            />
            {apiKeySaved ? (
              <SettingsAction grow tone="danger" label="清除 Key" disabled={apiKeyBusy} onPress={onClearApiKey} />
            ) : null}
          </View>
          <SiteSettingRow
            label="手动粘贴 Key"
            accessibilityLabel={manualEntry ? '收起手动备用' : '手动粘贴备用'}
            expanded={manualEntry}
            onPress={() => {
              setManualExpansion((value) => (value === 'expanded' ? 'collapsed' : 'expanded'));
              if (manualEntry) {
                keyInput.current?.blur();
                setDraft({ value: '' });
              }
            }}
          />
          {manualExpansion !== 'unopened' ? (
            <ExpandableContent expanded={manualEntry} style={settingStyles.manualEntry}>
              <AppTextInput
                ref={keyInput}
                variant="outlined"
                label="NodeImage API Key"
                accessibilityLabel="NodeImage API Key 输入"
                aria-label="NodeImage API Key 输入"
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect={false}
                placeholder="NodeImage API Key"
                placeholderTextColor={theme.muted}
                secureTextEntry
                value={draft.value}
                onChange={recordUserInteraction}
                onChangeText={(value) => setDraft({ value })}
              />
              <SettingsAction
                tone="confirm"
                label={apiKeyBusy ? '保存中' : '保存 Key'}
                accessibilityLabel={apiKeyBusy ? '保存中' : '保存 Key'}
                loading={apiKeyBusy}
                disabled={apiKeyBusy || !draft.value.trim()}
                onPress={() => {
                  void onSaveApiKey(draft.value).then((saved) => {
                    if (saved) setDraft((current) => (current === draft ? { value: '' } : current));
                  });
                }}
              />
            </ExpandableContent>
          ) : null}
        </ExpandableContent>
      ) : null}
    </>
  );
}

export function NodeSeekAttendancePanel({
  board,
  busy,
  loading,
  error,
  state,
  styles,
  onCheckIn,
  onRefresh
}: {
  board?: NodeSeekAttendanceBoard;
  busy: boolean;
  loading: boolean;
  error: unknown;
  state: NodeSeekCheckInState;
  styles: MoreScreenStyles;
  onCheckIn: (random: boolean) => void;
  onRefresh: () => void;
}) {
  const { styles: attendanceStyles, theme } = useReaderThemeStyles(createAttendanceStyles);
  const [pendingMode, setPendingMode] = useState<'normal' | 'random'>('normal');
  const record = board?.record || (state.kind === 'signed' ? state.record : null);
  const pending = state.kind === 'confirmed-pending' || state.kind === 'result-unknown';
  const working = busy || loading;
  const showCheckInActions = board?.record === null && !record && !pending && !error;
  const canCheckIn = showCheckInActions && !working;

  let status: string;
  if (record) status = `今日已签到 · 获得 ${record.gain} 鸡腿`;
  else if (state.kind === 'confirmed-pending')
    status = working ? '签到成功，正在读取收益…' : '签到成功，收益暂时无法读取';
  else if (state.kind === 'result-unknown') status = working ? '正在确认签到结果…' : '签到结果暂未确认，请稍后查看';
  else if (busy) status = '签到处理中…';
  else if (loading) status = '正在读取签到状态…';
  else if (error) status = '签到状态读取失败，请重试';
  else status = board ? '今日未签到' : '签到状态尚未读取';

  return (
    <View style={attendanceStyles.section}>
      <View style={attendanceStyles.statusRow}>
        {record ? <CalendarCheck size={16} color={theme.success} strokeWidth={1.8} /> : null}
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.meta, attendanceStyles.status, record && attendanceStyles.signed]}
        >
          {status}
        </Text>
      </View>
      {showCheckInActions ? (
        <View style={attendanceStyles.actions}>
          <SettingsAction
            grow
            icon={CalendarCheck}
            label="普通签到"
            tone="primary"
            loading={busy && pendingMode === 'normal'}
            disabled={!canCheckIn}
            onPress={() => {
              setPendingMode('normal');
              onCheckIn(false);
            }}
          />
          <SettingsAction
            grow
            icon={Dices}
            label="随机签到"
            loading={busy && pendingMode === 'random'}
            disabled={!canCheckIn}
            onPress={() => {
              setPendingMode('random');
              onCheckIn(true);
            }}
          />
        </View>
      ) : null}
      {error ? <SettingsAction label="重试签到状态" loading={loading} disabled={working} onPress={onRefresh} /> : null}
    </View>
  );
}
