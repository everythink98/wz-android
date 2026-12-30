import { recordUserInteraction } from '@/platform/activity/userPresence';
import type { MoreScreenStyles } from '../styles';
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { NavigationContext } from '@react-navigation/native';
import { Keyboard, Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { AppDialog, useDialogSignal } from '@/ui/controls/appDialog';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { ArrowLeft, Check, Pencil, Plus, Trash2, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { NetworkField, SettingsFormActions } from './SettingsControls';
import { useCloseOnBack } from '../useCloseOnBack';
import { IconButton } from '@/ui/controls/ButtonControls';
import { EmptyText } from '@/ui/controls/FeedbackStates';
import { SettingRail } from '@/ui/controls/SelectionControls';
import { KeyboardEvents, useKeyboardState } from 'react-native-keyboard-controller';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { alphaColor, type ReaderTheme } from '@/ui/theme/tokens';
import {
  createNetworkProxyProfile,
  validateNetworkProxyProfile,
  type NetworkProxyProfile,
  type NetworkProxyProtocol,
  type NetworkProxyState
} from '@/platform/network/networkProxy';
import { errorMessage } from '@/platform/network/errors';
import { proxyStyles } from '../networkStyles';

type Draft = Omit<Required<NetworkProxyProfile>, 'id' | 'port'> & { port: string };
type ProxyForm = { target: { mode: 'create' | 'edit'; id: string }; draft: Draft; submitted?: boolean };

const emptyDraft: Draft = {
  name: '',
  protocol: 'socks5',
  host: '',
  port: '',
  username: '',
  password: ''
};

export function NetworkProxyScreen({
  active,
  applyError,
  applyStatus,
  confirmedState,
  proxyState,
  styles,
  theme,
  onClose,
  onDeleteProfile,
  onSelectProfile,
  onUpsertProfile
}: {
  active: boolean;
  applyError: string;
  applyStatus: string;
  confirmedState?: NetworkProxyState;
  proxyState: NetworkProxyState;
  styles: MoreScreenStyles;
  theme: ReaderTheme;
  onClose: () => void;
  onDeleteProfile: (id: string) => Promise<void>;
  onSelectProfile: (id: string) => Promise<void>;
  onUpsertProfile: (profile: NetworkProxyProfile) => Promise<void>;
}) {
  const navigation = useContext(NavigationContext);
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [form, latestForm, setForm] = useImmediateState<ProxyForm | null>(null);
  const draft = form?.draft ?? emptyDraft;
  const target = form?.target;
  const [running, currentTask, setRunning] = useImmediateState<AbortSignal | null>(null);
  const busy = !!running && !running.aborted;
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));
  const opening = useMemo(() => (active ? {} : null), [active]);
  const dialogSignal = useDialogSignal(opening);
  const draftProfile = useMemo(
    () => target && createNetworkProxyProfile({ ...draft, id: target.id, port: Number(draft.port) }),
    [draft, target]
  );
  const errors = useMemo(() => (draftProfile ? validateNetworkProxyProfile(draftProfile) : {}), [draftProfile]);
  const visibleErrors = form?.submitted ? errors : {};
  const selecting = selectedIds.length > 0;
  const applying = applyStatus === 'applying';
  const shownState = applying ? (confirmedState ?? proxyState) : proxyState;
  const accentColor = theme.accent;
  const accentSoftColor = alphaColor(theme.primary, theme.dark ? 0.14 : 0.06);
  const accentBorderColor = alphaColor(theme.primary, theme.dark ? 0.28 : 0.16);
  const cardColor = theme.surface;
  const pageColor = theme.background;
  const readySignal = () => {
    const signal = dialogSignal();
    return signal !== currentTask.current && navigation?.isFocused() !== false ? signal : null;
  };
  const updateDraft = (patch: Partial<Draft>) => {
    const current = latestForm.current;
    if (!current || current.target !== target || !readySignal()) return;
    setForm({ ...current, draft: { ...current.draft, ...patch } });
  };

  const clearSelection = useCallback(() => setSelectedIds([]), []);
  useCloseOnBack(active && selecting, clearSelection);

  useEffect(() => {
    if (!active) {
      setForm(null);
      clearSelection();
    }
  }, [active, clearSelection, setForm]);

  useEffect(() => {
    if (!target) return;
    const hide = KeyboardEvents.addListener('keyboardDidHide', () => Keyboard.dismiss());
    return () => hide.remove();
  }, [target]);

  useEffect(() => {
    setSelectedIds((current) => current.filter((id) => proxyState.profiles.some((profile) => profile.id === id)));
  }, [proxyState.profiles]);

  const executeProxyTask = async (task: () => Promise<void>) => {
    const signal = readySignal();
    if (!signal || latestForm.current !== form) return false;
    setRunning(signal);
    try {
      await task();
      return !signal.aborted;
    } catch (error) {
      if (!signal.aborted) AppDialog.show('服务器代理', errorMessage(error), undefined, { signal });
      return false;
    } finally {
      if (!signal.aborted) setRunning(null);
    }
  };

  const closeDraft = () => {
    if (!target || latestForm.current?.target !== target || !readySignal()) return;
    Keyboard.dismiss();
    setForm(null);
  };

  const saveDraft = async () => {
    if (!form || !draftProfile || latestForm.current !== form || !readySignal()) return;
    if (Object.keys(errors).length) return setForm({ ...form, submitted: true });
    if (await executeProxyTask(() => onUpsertProfile(draftProfile))) closeDraft();
  };

  const openCreate = () => {
    if (!latestForm.current && readySignal())
      setForm({ target: { mode: 'create', id: createNetworkProxyProfile({}).id }, draft: emptyDraft });
  };

  const openEdit = (profile: NetworkProxyProfile) => {
    if (latestForm.current || !readySignal()) return;
    const { id, port, username = '', password = '', ...fields } = profile;
    setForm({ target: { mode: 'edit', id }, draft: { ...fields, port: String(port), username, password } });
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const confirmDeleteProfiles = (ids: readonly string[], message: string, onDeleted: () => void) => {
    const signal = readySignal();
    if (!signal || latestForm.current !== form) return;
    AppDialog.confirm(
      '删除代理',
      message,
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          const result = await executeProxyTask(async () => {
            for (const id of ids) await onDeleteProfile(id);
          });
          if (result) onDeleted();
        }
      },
      { signal }
    );
  };

  const deleteSelectedProfiles = () =>
    confirmDeleteProfiles(selectedIds, `确定删除选中的 ${selectedIds.length} 个代理？`, clearSelection);

  const deleteDraftProfile = () => {
    if (target?.mode === 'edit') confirmDeleteProfiles([target.id], `确定删除代理「${draft.name}」？`, closeDraft);
  };

  const renderProxyField = (
    field: Exclude<keyof Draft, 'protocol'>,
    label: string,
    extra: {
      autoCapitalize?: 'none';
      keyboardType?: 'number-pad';
      placeholder?: string;
      secureTextEntry?: boolean;
      style?: object;
    } = {}
  ) => {
    const error = visibleErrors[field];
    return (
      <View style={[styles.stack, extra.style]}>
        <NetworkField
          accessibilityLabel={label}
          multiline={field === 'host' || field === 'name'}
          editable={!busy}
          autoCapitalize={extra.autoCapitalize}
          autoComplete={extra.secureTextEntry ? 'off' : undefined}
          importantForAutofill={extra.secureTextEntry ? 'no' : undefined}
          autoCorrect={false}
          keyboardType={extra.keyboardType}
          placeholder={extra.placeholder}
          secureTextEntry={extra.secureTextEntry}
          value={draft[field]}
          onChange={recordUserInteraction}
          onChangeText={(value) => updateDraft({ [field]: value })}
        />
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
      </View>
    );
  };

  return (
    <View
      testID="network-proxy-settings"
      onTouchStart={recordUserInteraction}
      onTouchMove={recordUserInteraction}
      style={[styles.flex, { backgroundColor: pageColor, paddingTop: insets.top, paddingBottom: insets.bottom }]}
    >
      <View style={[styles.loginWebViewHeader, proxyStyles.header, { backgroundColor: theme.background }]}>
        <IconButton
          ghost
          iconOnly
          icon={selecting ? X : ArrowLeft}
          label={selecting ? '取消选择' : '返回'}
          onPress={selecting ? clearSelection : onClose}
        />
        <Text style={[styles.loginWebViewTitle, proxyStyles.headerTitle]} numberOfLines={1}>
          {selecting ? selectedIds.length : '管理代理'}
        </Text>
        {selecting ? (
          <IconButton
            ghost
            iconOnly
            icon={Trash2}
            label="删除选中的代理"
            disabled={busy}
            onPress={deleteSelectedProfiles}
          />
        ) : (
          <View style={proxyStyles.headerIcon} />
        )}
      </View>
      {applyError ? (
        <View style={[styles.errorBox, proxyStyles.errorBanner]}>
          <Text style={[styles.errorText, styles.flex]}>{applyError}</Text>
        </View>
      ) : null}
      <ScrollView
        overScrollMode="never"
        style={[styles.flex, { backgroundColor: cardColor }]}
        contentContainerStyle={proxyStyles.content}
      >
        <View style={[proxyStyles.card, { backgroundColor: cardColor }]}>
          {!proxyState.profiles.length ? <EmptyText text="还没有代理配置" /> : null}
          {proxyState.profiles.map((profile) => {
            const current = profile.id === shownState.activeId;
            const selected = selecting ? selectedIds.includes(profile.id) : current;
            const pending = applying && proxyState.enabled && profile.id === proxyState.activeId;
            const enabled = current && shownState.enabled;
            const failed = enabled && applyStatus === 'failed';
            let status = `${profile.protocol.toUpperCase()}${profile.username ? ' · 已填写账号' : ''}`;
            if (pending) status = '正在应用代理';
            else if (failed) status = '代理异常';
            else if (enabled) status = selecting || applying ? '已应用' : '✓ 已应用';
            return (
              <Pressable
                key={profile.id}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                style={({ pressed }) => [
                  proxyStyles.proxyRow,
                  ((current && !selecting) || pressed) && { backgroundColor: accentSoftColor }
                ]}
                onLongPress={() => setSelectedIds([profile.id])}
                onPress={() => {
                  if (selecting) toggleSelected(profile.id);
                  else void executeProxyTask(() => onSelectProfile(profile.id));
                }}
              >
                {selecting ? (
                  <View
                    style={[
                      proxyStyles.checkCircle,
                      { borderColor: theme.lineStrong },
                      selected && { backgroundColor: accentColor, borderColor: accentColor }
                    ]}
                  >
                    {selected ? <Check size={13} color={theme.onPrimary} strokeWidth={2.4} /> : null}
                  </View>
                ) : null}
                <View style={styles.flex}>
                  <View style={proxyStyles.addressLine}>
                    <Text style={[styles.menuLabel, proxyStyles.proxyAddress, { color: theme.ink }]} numberOfLines={1}>
                      {profile.name}
                    </Text>
                    {current ? (
                      <View
                        style={[
                          proxyStyles.currentBadge,
                          {
                            backgroundColor: selecting ? accentSoftColor : cardColor,
                            borderColor: accentBorderColor
                          }
                        ]}
                      >
                        <Text style={[styles.proxyCurrentLabel, { color: accentColor }]}>当前</Text>
                      </View>
                    ) : null}
                  </View>
                  <View style={[proxyStyles.addressLine, proxyStyles.proxyDetails]}>
                    <Text style={[styles.meta, proxyStyles.proxyHost]} numberOfLines={1}>
                      {profile.host}:{profile.port}
                    </Text>
                    <Text
                      style={[
                        styles.meta,
                        proxyStyles.proxyStatus,
                        (pending || enabled) && { color: failed ? theme.danger : accentColor }
                      ]}
                    >
                      {status}
                    </Text>
                  </View>
                </View>
                {!selecting ? (
                  <View style={proxyStyles.rowActions}>
                    <IconButton
                      ghost
                      iconOnly
                      iconSize={18}
                      icon={Pencil}
                      label="编辑代理"
                      disabled={busy}
                      onPress={() => openEdit(profile)}
                    />
                  </View>
                ) : null}
              </Pressable>
            );
          })}
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            accessibilityState={{ disabled: busy }}
            style={({ pressed }) => [
              proxyStyles.addRow,
              (busy || pressed) && proxyStyles.addRowMuted,
              proxyState.profiles.length ? { borderTopColor: theme.line, marginTop: 6 } : proxyStyles.addRowFirst
            ]}
            onPress={openCreate}
          >
            <Plus size={18} color={accentColor} strokeWidth={2} />
            <Text style={[styles.proxyAddLabel, { color: accentColor }]}>添加代理</Text>
          </Pressable>
        </View>
      </ScrollView>
      <ModalSheetFrame
        backdropLabel="关闭代理表单"
        bottomInset={Math.max(0, keyboardHeight - insets.bottom)}
        keyboardAvoiding={false}
        visible={active && !!form}
        onRequestClose={closeDraft}
      >
        <ModalSheetHeader
          title={target?.mode === 'edit' ? '编辑代理' : '新增代理'}
          closeLabel="关闭代理编辑"
          closeDisabled={busy}
          onClose={closeDraft}
        />
        <ScrollView
          overScrollMode="never"
          style={[styles.searchFilterBody, { maxHeight: Math.max(320, Math.round(height * 0.58)) }]}
          contentContainerStyle={[styles.searchFilterBodyInner, proxyStyles.sheetBody]}
          keyboardShouldPersistTaps="handled"
        >
          <SettingRail
            title="类型"
            outlined={false}
            disabled={busy}
            items={[
              { value: 'http', label: 'HTTP' },
              { value: 'socks5', label: 'SOCKS5' }
            ]}
            value={draft.protocol}
            onChange={(value) => updateDraft({ protocol: value as NetworkProxyProtocol })}
          />
          {renderProxyField('name', '名称', { placeholder: '代理名称' })}
          <View style={proxyStyles.fieldRow}>
            {renderProxyField('host', '服务器', {
              autoCapitalize: 'none',
              placeholder: 'IP 或域名',
              style: proxyStyles.fieldMain
            })}
            {renderProxyField('port', '端口', {
              keyboardType: 'number-pad',
              placeholder: '1–65535',
              style: proxyStyles.portField
            })}
          </View>
          <View style={proxyStyles.fieldRow}>
            {renderProxyField('username', '用户名', {
              autoCapitalize: 'none',
              placeholder: '可空',
              style: proxyStyles.fieldMain
            })}
            {renderProxyField('password', '密码', {
              autoCapitalize: 'none',
              placeholder: '可空',
              secureTextEntry: true,
              style: proxyStyles.fieldMain
            })}
          </View>
        </ScrollView>
        <SettingsFormActions
          plain
          busy={busy}
          confirmLabel="确定"
          onDelete={target?.mode === 'edit' ? deleteDraftProfile : undefined}
          onCancel={closeDraft}
          onConfirm={saveDraft}
        />
      </ModalSheetFrame>
    </View>
  );
}
