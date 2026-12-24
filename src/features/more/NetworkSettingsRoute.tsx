import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import { Keyboard, Pressable, ScrollView, SectionList, Text, View } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import {
  Activity,
  AppWindow,
  ArrowLeft,
  Check,
  ChevronRight,
  Cloud,
  Copy,
  Globe,
  Info,
  List,
  RefreshCw,
  Route,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Zap,
  type LucideIcon
} from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import { IconButton } from '@/ui/controls/ButtonControls';
import { AppSwitch, AppTextInput } from '@/ui/controls/InputControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { observeKeyboardTop } from '@/ui/controls/useAndroidModalKeyboard';
import { PillRail } from '@/ui/controls/SelectionControls';
import { readNetworkLog, type NetworkLogEntry } from '@/platform/diagnostics/networkLog';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useDraftState } from '@/ui/hooks/useDraftState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useOwnerSignal, useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { errorMessage } from '@/platform/network/errors';
import { sourceCatalog, sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import { checkForumConnectivity } from '@/sources/forumConnectivity';
import {
  activeNetworkProxyProfile,
  networkMode,
  normalizeDohUrl,
  type NetworkMode
} from '@/platform/network/networkProxy';
import { NetworkProxyScreen } from './components/NetworkProxyScreen';
import { SettingsFormActions } from './components/SettingsControls';
import { useMoreRouteRuntime, type MoreRouteRuntimeValue } from './MoreRouteRuntime';
import { createMoreScreenStyles } from './styles';
import { createNetworkSettingsStyles } from './networkStyles';

const modeRows: { id: NetworkMode; title: string; description: string; icon: LucideIcon }[] = [
  { id: 'system', title: '跟随系统', description: '使用系统的网络和 DNS 设置', icon: Smartphone },
  { id: 'doh', title: 'DoH + ECH', description: '加密域名查询，支持时启用 ECH', icon: ShieldCheck },
  { id: 'proxy', title: '应用代理', description: '通过 HTTP 或 SOCKS5 代理连接', icon: Route }
];

type Runtime = MoreRouteRuntimeValue['proxy'];

const dohServices = [
  { name: 'Edge Smart DoH', url: 'https://edge.1molchuan.top/dns-query', note: '调整部分站点的解析结果', icon: Zap },
  {
    name: 'Cloudflare DNS',
    url: 'https://cf-doh.yormb.cn/cloudflare/dns-query',
    relay: 'Yormb',
    icon: Cloud
  },
  { name: 'Google Public DNS', url: 'https://cf-doh.yormb.cn/google/dns-query', relay: 'Yormb', icon: Globe }
] as const;

type DohService = (typeof dohServices)[number];

function serviceNote(service: DohService) {
  return 'relay' in service ? `由 ${service.relay} 转发查询` : service.note;
}

type DohDraft = {
  selection: DohService | 'custom' | undefined;
  customUrl: string;
  forceDoh: boolean;
};

type NetworkChange = { visit: AbortSignal } & (
  | { phase: 'choosing'; draft: DohDraft }
  | { phase: 'applying'; draft?: DohDraft }
  | { phase: 'failed'; draft?: DohDraft; message: string }
);

function resolveDohDraft(draft?: DohDraft): { endpoint?: string; error?: string } {
  if (draft?.selection !== 'custom') return { endpoint: draft?.selection?.url };
  const input = draft.customUrl.trim();
  if ('https://'.startsWith(input.toLowerCase())) return {};
  try {
    return { endpoint: normalizeDohUrl(input) };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function Section({
  title,
  status,
  busy,
  children
}: {
  title: string;
  status?: string;
  busy?: boolean;
  children: ReactNode;
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  return (
    <View>
      <View style={styles.sectionHeader}>
        <Text accessibilityRole="header" accessibilityState={{ busy }} style={styles.heading}>
          {title}
        </Text>
        {status ? (
          <Text accessibilityLiveRegion="polite" style={styles.status}>
            {status}
          </Text>
        ) : null}
      </View>
      <View style={styles.group}>{children}</View>
    </View>
  );
}

function ChoiceRow({
  title,
  icon: Icon,
  description,
  selected,
  opens,
  divider,
  disabled = false,
  onPress
}: {
  title: string;
  icon: LucideIcon;
  description?: string;
  selected?: boolean;
  opens?: string;
  divider?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createNetworkSettingsStyles);
  const color = selected ? theme.accent : theme.muted;
  return (
    <>
      {divider && <View style={[styles.divider, styles.actionDivider]} />}
      <Pressable
        accessibilityRole={selected === undefined ? 'button' : 'radio'}
        accessibilityHint={opens}
        accessibilityState={selected === undefined ? { disabled } : { checked: selected, disabled }}
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => [styles.row, styles.choice, pressed && styles.pressed, selected && styles.selected]}
      >
        <Icon size={21} strokeWidth={1.8} color={color} accessible={false} />
        <View style={styles.rowCopy}>
          <Text style={[styles.title, selected && styles.active]}>{title}</Text>
          {description ? <Text style={styles.description}>{description}</Text> : null}
        </View>
        {selected === undefined || (opens && !selected) ? (
          <ChevronRight size={18} color={theme.muted} accessible={false} />
        ) : (
          <View style={[styles.indicator, selected && styles.checked]}>
            {selected && <Check size={14} strokeWidth={2.6} color={theme.onPrimary} accessible={false} />}
          </View>
        )}
      </Pressable>
    </>
  );
}

function DohServiceSheet({
  visit,
  draft,
  subtitle,
  busy,
  canApply,
  addressError,
  applyError,
  onChange,
  onApply
}: {
  visit: AbortSignal;
  draft: DohDraft;
  subtitle?: string;
  busy: boolean;
  canApply: boolean;
  addressError?: string;
  applyError?: string;
  onChange: (change?: Partial<DohDraft>) => void;
  onApply: () => void;
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  const { selection } = draft;
  const forceHint = draft.forceDoh ? '连接 VPN 时仍使用所选服务' : 'VPN 接管阅坛时暂停，断开后自动恢复';
  const [panel, setPanel] = useState<'services' | 'address'>('services');
  const editing = selection === 'custom' && panel === 'address';
  useLayoutEffect(() => {
    if (selection !== 'custom' || busy) return;
    return observeKeyboardTop((top) => setPanel(top === undefined ? 'services' : 'address'));
  }, [selection, busy]);
  const showServices = () => {
    Keyboard.dismiss();
    setPanel('services');
  };
  const showInfo = () => {
    Keyboard.dismiss();
    const service =
      selection && selection !== 'custom' ? `${selection.name} · ${serviceNote(selection)}\n${selection.url}\n\n` : '';
    AppDialog.show(
      'DoH 与 ECH',
      service +
        'DoH 加密域名查询。服务商能看到域名，查询失败时不会自动切换。\n\n站点提供 ECH 配置时，原生请求会加密握手域名，否则使用普通 HTTPS。',
      undefined,
      { signal: visit }
    );
  };
  const close = () => {
    if (busy) return;
    Keyboard.dismiss();
    onChange();
  };
  return (
    <ModalSheetFrame visible backdropLabel="关闭 DoH 服务选择" onRequestClose={close}>
      <View style={styles.dohHeader}>
        {editing && (
          <IconButton iconOnly icon={ArrowLeft} label="返回服务列表" disabled={busy} onPress={showServices} />
        )}
        <View style={styles.rowCopy}>
          <ModalSheetHeader
            title={editing ? '自定义 DoH' : '选择 DoH 服务'}
            subtitle={subtitle}
            closeLabel="关闭 DoH 设置"
            closeDisabled={busy}
            onClose={close}
          />
        </View>
      </View>
      <View style={styles.dohForm}>
        {!editing && (
          <ScrollView style={styles.dohList} overScrollMode="never" keyboardShouldPersistTaps="handled">
            {dohServices.map((service) => (
              <ChoiceRow
                key={service.url}
                title={service.name}
                icon={service.icon}
                description={serviceNote(service)}
                selected={selection === service}
                disabled={busy}
                onPress={() => onChange({ selection: service })}
              />
            ))}
            <ChoiceRow
              title="自定义"
              icon={SlidersHorizontal}
              description={selection === 'custom' ? undefined : '填写其他 HTTPS 服务地址'}
              selected={selection === 'custom'}
              disabled={busy}
              onPress={() => {
                if (selection !== 'custom' && !draft.customUrl) setPanel('address');
                onChange({ selection: 'custom' });
              }}
            />
            <View style={styles.divider} />
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel="强制使用 DoH"
              accessibilityHint={forceHint}
              accessibilityState={{ checked: draft.forceDoh, disabled: busy }}
              disabled={busy}
              onPress={() => onChange({ forceDoh: !draft.forceDoh })}
              style={({ pressed }) => [styles.row, styles.choice, pressed && styles.pressed]}
            >
              <View style={styles.rowCopy}>
                <Text style={styles.title}>强制使用 DoH</Text>
                <Text style={styles.description}>{forceHint}</Text>
              </View>
              <View pointerEvents="none" importantForAccessibility="no-hide-descendants">
                <AppSwitch value={draft.forceDoh} disabled={busy} />
              </View>
            </Pressable>
          </ScrollView>
        )}
        {selection === 'custom' && (
          <View style={styles.dohDetails}>
            <AppTextInput
              accessibilityLabel="DoH 服务地址"
              accessibilityHint={addressError}
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect={false}
              autoFocus={!draft.customUrl}
              keyboardType="url"
              placeholder="https://…/dns-query"
              editable={!busy}
              value={draft.customUrl}
              onChangeText={(customUrl) => onChange({ customUrl })}
            />
            {addressError && (
              <Text accessibilityRole="alert" style={styles.error}>
                {addressError}
              </Text>
            )}
          </View>
        )}
      </View>
      {applyError ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {applyError}
        </Text>
      ) : null}
      <SettingsFormActions
        busy={busy}
        leading={<IconButton iconOnly icon={Info} label="DoH 与 ECH 说明" disabled={busy} onPress={showInfo} />}
        confirmLabel="应用"
        busyLabel="应用"
        disabled={!canApply}
        onCancel={close}
        onConfirm={onApply}
      />
    </ModalSheetFrame>
  );
}

const logFilters = [
  { value: 'all', label: '全部', empty: '还没有网络记录。访问论坛后可在这里查看。' },
  {
    value: 'failed',
    label: '仅看失败',
    empty: '最近没有失败记录。',
    matches: (entry: NetworkLogEntry) => entry.failed
  },
  {
    value: 'ech',
    label: 'ECH 握手',
    empty: '暂无 ECH 握手记录。',
    matches: (entry: NetworkLogEntry) => entry.ech !== undefined
  }
];

function NetworkLogScreen({ focused }: { focused: boolean }) {
  const navigation = useNavigation();
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  const [entries, setEntries] = useState<NetworkLogEntry[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [filter, setFilter] = useState(logFilters[0]);
  const [refresh, setRefresh] = useState(0);
  const [copyStatus, setCopyStatus] = useState('');
  const log = useScopedVisit(focused ? String(refresh) : null);
  const selection = useScopedVisit(focused && status !== 'loading' ? `${refresh}:${filter.value}` : null);
  useEffect(() => {
    if (!log.isCurrent()) return;
    setCopyStatus('');
    setStatus('loading');
    void readNetworkLog().then(
      (rows) => {
        if (!log.isCurrent()) return;
        setEntries(rows);
        setStatus('ready');
      },
      () => {
        if (log.isCurrent()) setStatus('error');
      }
    );
  }, [log]);
  const visible = (filter.matches ? entries.filter(filter.matches) : entries).slice(0, 80);
  const sections: { title: string; data: NetworkLogEntry[] }[] = [];
  for (const entry of visible) {
    const date = new Date(entry.time);
    const title = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
    const last = sections[sections.length - 1];
    if (last?.title === title) last.data.push(entry);
    else sections.push({ title, data: [entry] });
  }
  const copyLog = async () => {
    if (!selection.isCurrent() || !navigation.isFocused()) return;
    const lines = visible.map((entry) =>
      [new Date(entry.time).toISOString(), entry.site, entry.stage, entry.result].join(' · ')
    );
    const ok = await Clipboard.setStringAsync(lines.join('\n')).catch(() => false);
    if (selection.isCurrent()) setCopyStatus(ok ? '已复制当前显示的网络日志。' : '复制失败，请重试。');
  };
  return (
    <View style={styles.page}>
      <View style={styles.logToolbar}>
        <View style={styles.logFilters}>
          <PillRail
            items={logFilters}
            variant="subtabs"
            value={filter.value}
            onChange={(value) => {
              setFilter(logFilters.find((item) => item.value === value) ?? logFilters[0]);
              setCopyStatus('');
            }}
          />
        </View>
        <IconButton
          iconOnly
          icon={RefreshCw}
          label="刷新日志"
          loading={status === 'loading'}
          onPress={() => setRefresh((value) => value + 1)}
        />
        <IconButton
          iconOnly
          icon={Copy}
          label="复制日志"
          disabled={!visible.length || status === 'loading'}
          onPress={() => void copyLog()}
        />
      </View>
      {copyStatus ? (
        <Text accessibilityLiveRegion="polite" style={[styles.description, styles.logFeedback]}>
          {copyStatus}
        </Text>
      ) : null}
      {status === 'error' ? (
        <Text accessibilityRole="alert" style={[styles.error, styles.logFeedback]}>
          暂时无法读取网络日志，请刷新重试。
        </Text>
      ) : null}
      <SectionList
        sections={sections}
        contentContainerStyle={styles.logList}
        stickySectionHeadersEnabled={false}
        keyExtractor={(entry, index) => `${entry.time}-${entry.site}-${entry.stage}-${index}`}
        renderSectionHeader={({ section }) => (
          <Text accessibilityRole="header" style={styles.logDay}>
            {section.title}
          </Text>
        )}
        renderItem={({ item }) => (
          <View style={styles.logRow}>
            <View style={styles.logLine}>
              <Text style={styles.logSite}>
                {item.site} · {item.stage}
              </Text>
              <Text style={styles.logTime}>{new Date(item.time).toTimeString().slice(0, 8)}</Text>
            </View>
            <Text style={[styles.description, item.ech === 'encrypted' && styles.active, item.failed && styles.error]}>
              {item.result}
            </Text>
          </View>
        )}
        ListEmptyComponent={
          status === 'ready' ? <Text style={[styles.description, styles.logDay]}>{filter.empty}</Text> : undefined
        }
        ListFooterComponent={visible.length === 80 ? <Text style={styles.logDay}>显示最近 80 条记录</Text> : undefined}
      />
    </View>
  );
}

function ConnectivityTest({
  fetcher,
  disabled,
  canStart
}: {
  fetcher: Runtime['networkProxyFetcher'];
  disabled: boolean;
  canStart: () => boolean;
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  const currentSignal = useOwnerSignal(useNavigation());
  const running = useRef(false);
  const [results, setResults] = useState<Partial<Record<Source, Awaited<ReturnType<typeof checkForumConnectivity>>>>>();
  const test = async () => {
    const signal = currentSignal();
    if (!signal || !canStart() || running.current) return;
    running.current = true;
    setResults({});
    try {
      await Promise.all(
        sourceValues.map(async (source) => {
          const result = await checkForumConnectivity(source, fetcher, signal);
          if (!signal.aborted) setResults((previous) => ({ ...previous, [source]: result }));
        })
      );
    } finally {
      running.current = false;
    }
  };
  const testing = !!results && sourceValues.some((source) => !results[source]);
  return (
    <>
      <ChoiceRow
        icon={Activity}
        title={testing ? '正在测试当前网络' : '测试当前网络'}
        disabled={disabled || testing}
        onPress={() => void test()}
      />
      {results &&
        sourceValues.map((source) => {
          const result = results[source];
          return (
            <View key={source}>
              <View style={styles.divider} />
              <View style={styles.row}>
                <Text style={[styles.title, styles.rowCopy]}>{sourceCatalog[source].label}</Text>
                <Text
                  accessibilityLiveRegion="polite"
                  style={[result?.failed ? styles.error : styles.description, styles.logResult]}
                >
                  {result ? `${result.message} · ${result.latencyMs} ms` : '测试中'}
                </Text>
              </View>
            </View>
          );
        })}
    </>
  );
}

function NetworkSettingsOverview({
  runtime,
  focused,
  currentVisit,
  openPage,
  openVerification
}: {
  runtime: Runtime;
  focused: boolean;
  currentVisit: () => AbortSignal | null;
  openPage: (params: NonNullable<RootStackParamList['NetworkSettings']>) => void;
  openVerification?: () => void;
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  const [change, latest, setChange] = useDraftState<NetworkChange | undefined>(undefined);
  const active = focused && !change?.visit.aborted ? change : undefined;
  const dohDraft = active?.draft;
  const { endpoint, error: addressError } = resolveDohDraft(dohDraft);
  const applying = runtime.applyStatus === 'applying' || active?.phase === 'applying';
  const loading = runtime.applyStatus === 'loading';
  const shownState = loading ? undefined : applying ? runtime.confirmedState : runtime.proxyState;
  const selected = shownState ? networkMode(shownState) : undefined;
  const profile = shownState && activeNetworkProxyProfile(shownState);
  const savedUrl = shownState?.dohUrl;
  const preset = dohServices.find((service) => service.url === savedUrl);
  const presetName = preset && 'relay' in preset ? `${preset.name} · ${preset.relay} 转发` : preset?.name;
  const dohName = savedUrl ? (presetName ?? `自定义 · ${new URL(savedUrl).host}`) : undefined;
  const busy = applying || loading;
  const failed = !applying && runtime.applyStatus === 'failed';
  const paused = !failed && selected === 'doh' && runtime.effectiveMode === 'system';
  const forceDoh = !!shownState?.forceDoh;
  const dohDescription = paused ? `VPN 已接管，暂停 ${dohName}` : forceDoh ? `强制使用 ${dohName}` : dohName;
  const canApplyDoh = !!endpoint && (endpoint !== savedUrl || dohDraft?.forceDoh !== forceDoh || failed);
  const committed = useCommittedRef({ runtime, change, busy });
  const readyVisit = () => (committed.current.busy || latest.current !== change ? null : currentVisit());
  const choose = async (mode: NetworkMode, visit: AbortSignal, confirmedReset = false) => {
    if (readyVisit() !== visit) return;
    const current = committed.current.runtime;
    if (mode === 'system' && current.canResetDamagedConfiguration !== confirmedReset) return;
    if (networkMode(current.proxyState) === mode && mode !== 'doh' && current.applyStatus !== 'failed') return;
    if (mode === 'doh' && !canApplyDoh) return;
    if (mode === 'proxy' && !current.activeProfile) return openPage({ page: 'proxies', intent: 'enable' });
    setChange({ phase: 'applying', visit, draft: dohDraft });
    try {
      if (mode === 'doh') await current.setNetworkMode(mode, endpoint, dohDraft?.forceDoh);
      else await current.setNetworkMode(mode);
      if (currentVisit() === visit) {
        if (mode === 'doh') Keyboard.dismiss();
        setChange(undefined);
      }
    } catch (error) {
      if (currentVisit() === visit)
        setChange({ phase: 'failed', visit, draft: dohDraft, message: errorMessage(error) });
    }
  };
  const requestMode = (mode: NetworkMode) => {
    const visit = readyVisit();
    if (!visit) return;
    if (mode === 'doh') {
      setChange({
        phase: 'choosing',
        visit,
        draft: {
          selection: preset ?? (savedUrl ? 'custom' : undefined),
          customUrl: preset ? '' : (savedUrl ?? ''),
          forceDoh
        }
      });
      return;
    }
    if (mode === 'system' && committed.current.runtime.canResetDamagedConfiguration) {
      AppDialog.confirm(
        '重置代理配置？',
        '将清除损坏的代理配置并恢复跟随系统。之后可以重新添加代理。',
        { text: '重置', style: 'destructive', onPress: () => void choose('system', visit, true) },
        { signal: visit }
      );
    } else void choose(mode, visit);
  };
  const status = failed ? '连接状态待确认' : loading ? '正在读取网络设置' : runtime.systemNetworkLabel;
  let dohSubtitle;
  if (failed) dohSubtitle = status;
  else if (runtime.effectiveMode === 'proxy') dohSubtitle = '应用后将停用当前代理';
  else if (savedUrl) dohSubtitle = `${paused ? 'VPN 连接中，已暂停' : '当前服务'} · ${preset?.name ?? '自定义'}`;
  const applyError = applying ? '' : active?.phase === 'failed' ? active.message : runtime.applyError;
  const showDiagnostics = !loading && !failed;

  return (
    <>
      <ScrollView style={styles.page} contentContainerStyle={styles.content} testID="network-settings">
        <Section title="网络模式" status={status} busy={busy}>
          {modeRows.map((row) => (
            <ChoiceRow
              key={row.id}
              icon={row.icon}
              title={row.title}
              description={row.id === 'doh' && dohDescription ? dohDescription : row.description}
              opens={row.id === 'doh' ? '选择 DoH 服务' : undefined}
              selected={!failed && selected === row.id}
              disabled={busy}
              onPress={() => requestMode(row.id)}
            />
          ))}
          {!!shownState?.profiles.length && (
            <ChoiceRow
              icon={SlidersHorizontal}
              title="管理代理"
              description={profile?.name}
              disabled={busy}
              onPress={() => readyVisit() && openPage({ page: 'proxies', intent: 'manage' })}
            />
          )}
        </Section>
        {!dohDraft && applyError ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {applyError}
          </Text>
        ) : null}
        <Section title="诊断">
          {focused && showDiagnostics && (
            <ConnectivityTest
              key={profile && selected === 'proxy' ? profile.id : paused ? 'vpn' : (savedUrl ?? selected)}
              fetcher={runtime.networkProxyFetcher}
              disabled={busy}
              canStart={() => !!readyVisit()}
            />
          )}
          {openVerification && showDiagnostics && (
            <ChoiceRow
              icon={AppWindow}
              divider
              title="打开网站验证页"
              disabled={busy}
              onPress={() => readyVisit() && openVerification()}
            />
          )}
          <ChoiceRow icon={List} divider={showDiagnostics} title="网络日志" onPress={() => openPage({ page: 'log' })} />
        </Section>
      </ScrollView>
      {active && dohDraft && (
        <DohServiceSheet
          visit={active.visit}
          draft={dohDraft}
          subtitle={dohSubtitle}
          busy={busy}
          canApply={canApplyDoh}
          addressError={addressError}
          applyError={applyError}
          onChange={(edit) => {
            const current = latest.current;
            if (
              !current?.draft ||
              current.phase === 'applying' ||
              current.visit !== currentVisit() ||
              committed.current.change !== change ||
              committed.current.busy
            )
              return;
            setChange(edit && { phase: 'choosing', visit: current.visit, draft: { ...current.draft, ...edit } });
          }}
          onApply={() => void choose('doh', active.visit)}
        />
      )}
    </>
  );
}

export function NetworkSettingsRoute({
  navigation,
  route
}: NativeStackScreenProps<RootStackParamList, 'NetworkSettings'>) {
  const { account, proxy } = useMoreRouteRuntime();
  const focused = useIsFocused();
  const committedProxy = useCommittedRef(proxy);
  const profileIntent = route.params?.page === 'proxies' ? route.params.intent : undefined;
  const visit = useScopedVisit(focused ? `${route.key}:${profileIntent ?? route.params?.page ?? 'overview'}` : null);
  const readSignal = useOwnerSignal(focused ? visit : null);
  const currentVisit = () => (navigation.isFocused() ? readSignal() : null);
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  if (profileIntent) {
    const selectProfile = async (id: string) => {
      const visit = currentVisit();
      if (!visit) return;
      await committedProxy.current.selectProxyProfile(id);
      if (profileIntent !== 'enable' || currentVisit() !== visit) return;
      await committedProxy.current.setNetworkMode('proxy');
      if (currentVisit() === visit) navigation.goBack();
    };
    return (
      <NetworkProxyScreen
        active={focused}
        applyError={proxy.applyError}
        applyStatus={proxy.applyStatus}
        confirmedState={proxy.confirmedState}
        proxyState={proxy.proxyState}
        styles={styles}
        theme={theme}
        onClose={() => {
          if (currentVisit()) navigation.goBack();
        }}
        onDeleteProfile={proxy.deleteProxyProfile}
        onSelectProfile={selectProfile}
        onUpsertProfile={async (profile) => {
          const visit = currentVisit();
          if (!visit) return;
          await proxy.upsertProxyProfile(profile);
          if (profileIntent === 'enable' && currentVisit() === visit) await selectProfile(profile.id);
        }}
      />
    );
  }
  if (route.params?.page === 'log') return <NetworkLogScreen focused={focused} />;
  return (
    <NetworkSettingsOverview
      runtime={proxy}
      focused={focused}
      currentVisit={currentVisit}
      openPage={(params) => {
        if (currentVisit()) navigation.push('NetworkSettings', params);
      }}
      openVerification={
        account.enabledSessionSources.includes('linuxdo')
          ? () => {
              if (currentVisit()) void account.center.command({ type: 'open-linuxdo-verification' });
            }
          : undefined
      }
    />
  );
}
