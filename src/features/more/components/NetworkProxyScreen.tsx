import { AppTextInput as TextInput } from '@/ui/controls/InputControls';
import { recordUserInteraction } from '@/platform/network/userPresence';
import type { MoreScreenStyles } from '../styles';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { NavigationContext } from '@react-navigation/native';
import { BackHandler, Keyboard, Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { AppDialog, useDialogSignal } from '@/ui/controls/appDialog';
import { ArrowLeft, Check, Pencil, Plus, Trash2, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SettingsFormActions } from './SettingsControls';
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

type ProxyOpeningState = { phase: 'closed' } | { phase: 'ready' | 'running'; opening: object };

type Draft = {
  id?: string;
  name: string;
  protocol: NetworkProxyProtocol;
  host: string;
  port: string;
  username: string;
  password: string;
};

type ProxyDraftState =
  | { mode: 'closed' }
  | { mode: 'create'; draft: Draft; submitted: boolean }
  | { mode: 'edit'; draft: ReturnType<typeof draftFromProfile>; submitted: boolean };

const emptyDraft: Draft = {
  name: '',
  protocol: 'socks5',
  host: '',
  port: '',
  username: '',
  password: ''
};

function draftFromProfile(profile: NetworkProxyProfile): Draft {
  return {
    id: profile.id,
    name: profile.name,
    protocol: profile.protocol,
    host: profile.host,
    port: String(profile.port),
    username: profile.username || '',
    password: profile.password || ''
  };
}

function profileFromDraft(draft: Draft) {
  return createNetworkProxyProfile({
    id: draft.id,
    name: draft.name,
    protocol: draft.protocol,
    host: draft.host,
    port: Number(draft.port),
    username: draft.username,
    password: draft.password
  });
}

function protocolLabel(protocol: NetworkProxyProtocol) {
  return protocol === 'socks5' ? 'SOCKS5' : 'HTTP';
}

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
  const [draftState, setDraftState] = useState<ProxyDraftState>({ mode: 'closed' });
  const draft = draftState.mode === 'closed' ? emptyDraft : draftState.draft;
  const draftMode = draftState.mode === 'closed' ? null : draftState.mode;
  const submitted = draftState.mode !== 'closed' && draftState.submitted;
  const [busy, setBusy] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));
  const opening = useMemo(() => (active ? {} : null), [active]);
  const dialogSignal = useDialogSignal(opening);
  const activeOpening = useRef<ProxyOpeningState>(opening ? { phase: 'ready', opening } : { phase: 'closed' });
  const draftProfile = useMemo(() => profileFromDraft(draft), [draft]);
  const errors = useMemo(() => validateNetworkProxyProfile(draftProfile), [draftProfile]);
  const visibleErrors = submitted ? errors : {};
  const selecting = selectedIds.length > 0;
  const applying = applyStatus === 'applying';
  const shownState = applying ? (confirmedState ?? proxyState) : proxyState;
  const accentColor = theme.accent;
  const accentSoftColor = alphaColor(theme.primary, theme.dark ? 0.14 : 0.06);
  const accentBorderColor = alphaColor(theme.primary, theme.dark ? 0.28 : 0.16);
  const cardColor = theme.surface;
  const pageColor = theme.background;
  const updateDraft = (patch: Partial<Omit<Draft, 'id'>>) => {
    setDraftState((current) => {
      if (current.mode === 'closed') return current;
      const draft = { ...current.draft, ...patch };
      return current.mode === 'edit'
        ? { ...current, draft: { ...draft, id: current.draft.id } }
        : { ...current, draft };
    });
  };

  useLayoutEffect(() => {
    activeOpening.current = opening ? { phase: 'ready', opening } : { phase: 'closed' };
    return () => {
      activeOpening.current = { phase: 'closed' };
    };
  }, [opening]);

  useEffect(() => {
    if (!active) {
      setDraftState({ mode: 'closed' });
      setBusy(false);
      setSelectedIds([]);
    }
  }, [active]);

  useEffect(() => {
    if (!active || !selecting) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (navigation?.isFocused() === false) return false;
      setSelectedIds([]);
      return true;
    });
    return () => back.remove();
  }, [active, navigation, selecting]);

  useEffect(() => {
    if (draftMode === null) return;
    const hide = KeyboardEvents.addListener('keyboardDidHide', () => Keyboard.dismiss());
    return () => hide.remove();
  }, [draftMode]);

  useEffect(() => {
    setSelectedIds((current) => current.filter((id) => proxyState.profiles.some((profile) => profile.id === id)));
  }, [proxyState.profiles]);

  const executeProxyTask = async (task: () => Promise<void>) => {
    if (
      navigation?.isFocused() === false ||
      !opening ||
      activeOpening.current.phase !== 'ready' ||
      activeOpening.current.opening !== opening
    ) {
      return false;
    }
    const request = { phase: 'running' as const, opening };
    activeOpening.current = request;
    setBusy(true);
    try {
      await task();
      return activeOpening.current === request;
    } catch (error) {
      if (activeOpening.current !== request) return false;
      const signal = dialogSignal();
      if (signal) AppDialog.show('服务器代理', errorMessage(error), undefined, { signal });
      return false;
    } finally {
      if (activeOpening.current === request) {
        activeOpening.current = { phase: 'ready', opening };
        setBusy(false);
      }
    }
  };

  const closeDraft = () => {
    if (busy) {
      return;
    }
    Keyboard.dismiss();
    setDraftState({ mode: 'closed' });
  };

  const saveDraft = async () => {
    setDraftState((current) => (current.mode === 'closed' ? current : { ...current, submitted: true }));
    if (Object.keys(errors).length) {
      return;
    }
    const result = await executeProxyTask(() => onUpsertProfile(draftProfile));
    if (!result) {
      return;
    }
    Keyboard.dismiss();
    setDraftState({ mode: 'closed' });
  };

  const openCreate = () => {
    setDraftState({ mode: 'create', draft: { ...emptyDraft, id: createNetworkProxyProfile({}).id }, submitted: false });
  };

  const openEdit = (profile: NetworkProxyProfile) => {
    setDraftState({ mode: 'edit', draft: draftFromProfile(profile), submitted: false });
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const chooseProfile = (profile: NetworkProxyProfile) => {
    if (selecting) {
      toggleSelected(profile.id);
      return;
    }
    if (profile.id !== proxyState.activeId || applyStatus === 'failed') {
      void executeProxyTask(() => onSelectProfile(profile.id));
    }
  };

  const confirmDeleteProfiles = (ids: readonly string[], message: string, onDeleted: () => void) => {
    const signal = dialogSignal();
    if (!signal) return;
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
    confirmDeleteProfiles(selectedIds, `确定删除选中的 ${selectedIds.length} 个代理？`, () => setSelectedIds([]));

  const deleteDraftProfile = () => {
    if (draftState.mode !== 'edit' || !draftState.draft.id) return;
    confirmDeleteProfiles([draftState.draft.id], `确定删除代理「${draftState.draft.name}」？`, () => {
      Keyboard.dismiss();
      setDraftState({ mode: 'closed' });
    });
  };

  const renderProxyField = (
    field: Exclude<keyof Draft, 'id' | 'protocol'>,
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
        <TextInput
          accessibilityLabel={label}
          autoCapitalize={extra.autoCapitalize}
          autoComplete={extra.secureTextEntry ? 'off' : undefined}
          importantForAutofill={extra.secureTextEntry ? 'no' : undefined}
          autoCorrect={false}
          keyboardType={extra.keyboardType}
          placeholder={extra.placeholder || label}
          placeholderTextColor={theme.muted}
          secureTextEntry={extra.secureTextEntry}
          style={styles.input}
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
          onPress={selecting ? () => setSelectedIds([]) : onClose}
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
            const active = profile.id === shownState.activeId;
            const selected = selectedIds.includes(profile.id);
            const activeApplying = applying && profile.id === proxyState.activeId;
            const activeDisplayedEnabled = active && shownState.enabled;
            let status = `${protocolLabel(profile.protocol)}${profile.username ? ' · 已填写账号' : ''}`;
            if (activeDisplayedEnabled) status = applyStatus === 'failed' ? '代理异常' : '已应用';
            if (activeApplying) status = '正在应用代理';
            const activeFailed = activeDisplayedEnabled && applyStatus === 'failed' && !activeApplying;
            const statusText =
              activeDisplayedEnabled && !selecting && !applying && !activeFailed ? `✓ ${status}` : status;
            return (
              <Pressable
                key={profile.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active || selected }}
                style={({ pressed }) => [
                  proxyStyles.proxyRow,
                  ((active && !selecting) || pressed) && { backgroundColor: accentSoftColor }
                ]}
                onLongPress={() => setSelectedIds([profile.id])}
                onPress={() => chooseProfile(profile)}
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
                    {active ? (
                      <View
                        style={[
                          proxyStyles.currentBadge,
                          {
                            backgroundColor: active && !selecting ? cardColor : accentSoftColor,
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
                        activeFailed
                          ? { color: theme.danger }
                          : activeApplying || activeDisplayedEnabled
                            ? { color: accentColor }
                            : null
                      ]}
                    >
                      {statusText}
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
        visible={active && draftMode !== null}
        onRequestClose={closeDraft}
      >
        <ModalSheetHeader
          title={draftMode === 'edit' ? '编辑代理' : '新增代理'}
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
            items={[
              { value: 'http', label: 'HTTP' },
              { value: 'socks5', label: 'SOCKS5' }
            ]}
            value={draft.protocol}
            onChange={(value) => updateDraft({ protocol: value as NetworkProxyProtocol })}
          />
          {renderProxyField('name', '名称')}
          <View style={proxyStyles.fieldRow}>
            {renderProxyField('host', '服务器', { autoCapitalize: 'none', style: proxyStyles.fieldMain })}
            {renderProxyField('port', '端口', { keyboardType: 'number-pad', style: proxyStyles.portField })}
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
          busy={busy}
          confirmLabel="确定"
          onDelete={draftMode === 'edit' ? deleteDraftProfile : undefined}
          onCancel={closeDraft}
          onConfirm={saveDraft}
        />
      </ModalSheetFrame>
    </View>
  );
}
