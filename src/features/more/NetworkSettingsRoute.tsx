import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import { Keyboard, ScrollView, SectionList, Text, View } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import {
  Activity,
  AppWindow,
  CircleAlert,
  CircleCheck,
  Clock3,
  Copy,
  List,
  RefreshCw,
  Route,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  type LucideIcon
} from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import { IconButton } from '@/ui/controls/ButtonControls';
import { PillRail } from '@/ui/controls/SelectionControls';
import {
  NETWORK_LOG_LIMIT,
  readNetworkLog,
  type NetworkLog,
  type NetworkLogResult,
  type NetworkLogEntry
} from '@/platform/diagnostics/networkLog';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useOwnerSignal, useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { errorMessage } from '@/platform/network/errors';
import { sourceCatalog, sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import { checkForumConnectivity } from '@/sources/forumConnectivity';
import {
  activeNetworkProxyProfile,
  beginDohSiteCheck,
  dohMeasurementError,
  measureDohServices,
  networkMode,
  systemNetworkLabel,
  type DohRecommendation,
  type NetworkMode
} from '@/platform/network/networkProxy';
import { NetworkProxyScreen } from './components/NetworkProxyScreen';
import { ChoiceRow, SettingsAction } from './components/SettingsControls';
import {
  DohServiceSheet,
  createDohDraft,
  resolveDohDraft,
  dohLabel,
  type DohDraft
} from './components/DohServiceSheet';
import { useMoreRouteRuntime, type MoreRouteRuntimeValue } from './MoreRouteRuntime';
import { createMoreScreenStyles } from './styles';
import { createNetworkSettingsStyles } from './networkStyles';

const modeRows: { id: NetworkMode; title: string; description: string; icon: LucideIcon }[] = [
  { id: 'system', title: '跟随系统', description: '使用系统的网络和 DNS 设置', icon: Smartphone },
  { id: 'doh', title: 'DoH + ECH', description: '加密域名查询，支持时启用 ECH', icon: ShieldCheck },
  { id: 'proxy', title: '应用代理', description: '通过 HTTP 或 SOCKS5 代理连接', icon: Route }
];

type Runtime = MoreRouteRuntimeValue['proxy'];

type TestTarget = { identity?: string; type?: string; readSignal: Runtime['readSignal'] };
type DohRun = { target: TestTarget; settings: DohDraft };

type NetworkChange = { visit: AbortSignal } & (
  | { phase: 'reading'; draft?: never }
  | { phase: 'choosing'; draft: DohDraft }
  | { phase: 'measuring'; draft: DohDraft; run: DohRun }
  | { phase: 'recommended'; draft: DohDraft; result: DohRecommendation; run: DohRun }
  | { phase: 'applying'; draft?: DohDraft }
  | { phase: 'failed'; draft?: DohDraft; message: string }
);

function displayedDraft(draft: DohDraft, result?: DohRecommendation) {
  if (!result || result.comparison?.decision === 'keep' || result.comparison?.decision === 'same') return draft;
  return { ...draft, dohUrl: result.dohUrl, echUrl: result.echUrl };
}

function Section({
  title,
  status,
  separated,
  busy,
  children
}: {
  title: string;
  status?: string;
  separated?: boolean;
  busy?: boolean;
  children?: ReactNode;
}) {
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  return (
    <View>
      {separated && <View style={styles.sectionGap} />}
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
      {children}
    </View>
  );
}

const logFilters: { value: keyof NetworkLog; label: string; empty: string }[] = [
  { value: 'all', label: '全部', empty: '还没有网络记录。访问论坛后可在这里查看。' },
  {
    value: 'failed',
    label: '仅看失败',
    empty: '最近没有失败记录。'
  },
  {
    value: 'ech',
    label: 'ECH 握手',
    empty: '暂无 ECH 握手记录。'
  }
];

const logFeedback = {
  loading: '',
  available: '',
  timeout: '读取网络日志超时，请刷新重试。',
  unavailable: '网络日志功能不可用。',
  failed: '暂时无法读取网络日志，请刷新重试。',
  superseded: '本次读取已被新请求替代，请刷新重试。',
  incomplete: '部分网络日志未能读取，请刷新重试。'
};

function NetworkLogScreen({ focused }: { focused: boolean }) {
  const navigation = useNavigation();
  const { styles } = useReaderThemeStyles(createNetworkSettingsStyles);
  const [entries, setEntries] = useState<NetworkLog | null>(null);
  const [status, setStatus] = useState<'loading' | NetworkLogResult['status']>('loading');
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
        if (rows.status === 'available' || rows.status === 'incomplete') setEntries(rows);
        setStatus(rows.status);
      },
      () => {
        if (log.isCurrent()) setStatus('failed');
      }
    );
  }, [log]);
  const visible = entries?.[filter.value] ?? [];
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
      {logFeedback[status] ? (
        <Text accessibilityRole="alert" style={[styles.error, styles.logFeedback]}>
          {logFeedback[status]}
          {visible.length > 0 && status !== 'incomplete' ? '仍显示上次读取的记录。' : ''}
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
          status === 'available' ? <Text style={[styles.description, styles.logDay]}>{filter.empty}</Text> : undefined
        }
        ListFooterComponent={
          visible.length === NETWORK_LOG_LIMIT ? (
            <Text style={styles.logDay}>显示最近 {NETWORK_LOG_LIMIT} 条记录</Text>
          ) : undefined
        }
      />
    </View>
  );
}

function useConnectivityTest({
  target,
  recordDohCheck,
  fetcher,
  disabled,
  canStart
}: {
  target: TestTarget | null;
  recordDohCheck: boolean;
  fetcher: Runtime['networkProxyFetcher'];
  disabled: boolean;
  canStart: () => boolean;
}) {
  const { styles, theme } = useReaderThemeStyles(createNetworkSettingsStyles);
  const currentSignal = useOwnerSignal(target);
  type Report = {
    target: TestTarget;
    results: Partial<Record<Source, Awaited<ReturnType<typeof checkForumConnectivity>>>>;
    controller?: AbortController;
  };
  const [report, latest, publish] = useImmediateState<Report | undefined>(undefined);
  const shown = report?.target === target ? report : undefined;

  const test = async () => {
    const owner = currentSignal();
    if (!owner || !target || !canStart()) return;
    if (shown?.controller) {
      if (latest.current?.controller !== shown.controller) return;
      shown.controller.abort();
      publish(undefined);
      return;
    }
    if (latest.current !== report) return;
    const controller = new AbortController();
    const stop = () => controller.abort();
    owner.addEventListener('abort', stop);
    publish({ target, results: {}, controller });
    const finish = recordDohCheck ? beginDohSiteCheck() : undefined;
    try {
      await Promise.all(
        sourceValues.map(async (source) => {
          const result = await checkForumConnectivity(source, fetcher, controller.signal);
          if (controller.signal.aborted) return;
          const results = { ...latest.current?.results, [source]: result };
          const completed = Object.values(results);
          if (completed.length === sourceValues.length) {
            publish({ target, results });
            finish?.(completed.filter((item) => item.transportFailed).length);
          } else publish({ target, results, controller });
        })
      );
    } finally {
      owner.removeEventListener('abort', stop);
    }
  };
  const testing = !!shown?.controller;
  const completed = Object.values(shown?.results ?? {});
  const needsVerification = completed.filter((item) => item.outcome === 'blocked').length;
  const failed = completed.filter((item) => item.outcome === 'failure').length;
  const summary = [needsVerification && `${needsVerification} 站需验证`, failed && `${failed} 站异常`]
    .filter(Boolean)
    .join(' · ');
  const title = !shown
    ? '四站访问测试'
    : testing
      ? `已完成 ${completed.length}/${sourceValues.length} 站`
      : `${completed.length - failed}/${sourceValues.length} 站连接正常`;
  const header = (
    <View style={[styles.row, styles.modeRow, styles.testBar]}>
      <View style={styles.modeIcon}>
        <Activity size={22} color={theme.muted} accessible={false} />
      </View>
      <View style={styles.rowCopy} accessibilityLiveRegion="polite" accessibilityState={{ busy: testing }}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.description}>
          {!shown ? '匿名访问首页并计时' : testing ? '等待其余站点响应' : summary || '显示本次首页请求耗时'}
        </Text>
      </View>
      <SettingsAction
        label={testing ? '取消测试' : shown ? '重新测试' : '测试当前网络'}
        plain
        disabled={disabled}
        onPress={() => void test()}
      />
    </View>
  );
  const results =
    shown &&
    sourceValues.map((source) => {
      const result = shown.results[source];
      const outcome = result?.outcome;
      const Icon = !outcome ? Clock3 : outcome === 'success' ? CircleCheck : CircleAlert;
      const color =
        outcome === 'success'
          ? theme.accent
          : outcome === 'failure'
            ? theme.danger
            : outcome === 'blocked'
              ? theme.warning
              : theme.muted;
      return (
        <View key={source} accessible style={styles.siteResult}>
          <View style={styles.siteMark}>
            <Icon size={18} color={color} accessible={false} />
          </View>
          <View style={styles.rowCopy}>
            <Text style={styles.title}>{sourceCatalog[source].label}</Text>
            <Text style={outcome === 'failure' ? styles.error : styles.description}>{result?.message ?? '测试中'}</Text>
          </View>
          {result && <Text style={styles.siteTime}>{result.latencyMs} ms</Text>}
        </View>
      );
    });
  return { testing, header, results };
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
  const [change, latest, setChange] = useImmediateState<NetworkChange | undefined>(undefined);
  const active = focused && !change?.visit.aborted ? change : undefined;
  const { systemNetwork, readSignal } = runtime;
  // Saved names and inactive profiles can change without replacing the admitted route.
  const { identity, type } = systemNetwork ?? {};
  const target = useMemo(
    () => (focused ? { identity, type, readSignal } : null),
    [focused, identity, type, readSignal]
  );
  const recommendation = active?.phase === 'recommended' && active.run.target === target ? active.result : undefined;
  const dohDraft = active?.draft && displayedDraft(active.draft, recommendation);
  const applying = runtime.applyStatus === 'applying' || active?.phase === 'applying';
  const loading = runtime.applyStatus === 'loading' || active?.phase === 'reading';
  const shownState = loading ? undefined : applying ? runtime.confirmedState : runtime.proxyState;
  const selected = shownState ? networkMode(shownState) : undefined;
  const profile = shownState && activeNetworkProxyProfile(shownState);
  const savedUrl = shownState?.dohUrl;
  const dohName = shownState && savedUrl ? dohLabel(shownState) : undefined;
  const preview = dohDraft && resolveDohDraft(dohDraft, shownState);
  const busy = applying || loading;
  const failed = !busy && runtime.applyStatus === 'failed';
  const paused = !failed && selected === 'doh' && runtime.effectiveMode === 'system';
  const measureBlock =
    selected === 'proxy' || runtime.effectiveMode === 'proxy'
      ? '停用应用代理后可优选。'
      : paused || type === 'vpn'
        ? '断开 VPN 后可优选。'
        : type === 'offline'
          ? '连接网络后可优选。'
          : undefined;
  const run = active && 'run' in active ? active.run : undefined;
  const measuring = active?.phase === 'measuring';
  useEffect(() => {
    if (!run) return;
    const controller = new AbortController();
    const current = () => {
      const next = latest.current;
      if (next && 'run' in next && next.run === run && !next.visit.aborted && !controller.signal.aborted) return next;
    };
    const fail = (message: string) => {
      const next = current();
      if (next) setChange({ phase: 'failed', visit: next.visit, draft: next.draft, message });
    };
    if (!current()) return;
    // A capability notification on the same network preserves the current test.
    if (busy || measureBlock || run.target !== target) {
      fail('网络已变化，请重新优选。');
      return;
    }
    if (measuring)
      void measureDohServices(run.settings, controller.signal).then(
        (result) => {
          const next = current();
          if (next?.phase === 'measuring') setChange({ ...next, phase: 'recommended', result });
        },
        (error) => fail(dohMeasurementError(error))
      );
    return () => controller.abort();
  }, [run, measuring, measureBlock, target, busy, latest, setChange]);
  const forceDoh = !!shownState?.forceDoh;
  const dohDescription = paused ? `VPN 已接管，暂停 ${dohName}` : forceDoh ? `强制使用 ${dohName}` : dohName;
  const canApplyDoh = !measuring && !!preview?.next?.dohUrl && (preview.changed || failed);
  const committed = useCommittedRef({ runtime, change, busy });
  const readyVisit = () => (committed.current.busy || latest.current !== change ? null : currentVisit());
  const choose = async (mode: NetworkMode, visit: AbortSignal, confirmedReset = false) => {
    if (readyVisit() !== visit) return;
    const current = committed.current.runtime;
    if (mode === 'system' && current.canResetDamagedConfiguration !== confirmedReset) return;
    if (networkMode(current.proxyState) === mode && mode !== 'doh' && current.applyStatus !== 'failed') return;
    if (mode === 'doh' && !canApplyDoh) return;
    setChange({ phase: 'applying', visit, draft: dohDraft });
    try {
      if (mode === 'doh' && preview?.next) {
        const { dohUrl, forceDoh: force, echUrl, dohServices, presetSeeds } = preview.next;
        if (preview.optionsChanged)
          await current.setNetworkMode(mode, dohUrl, force, { echUrl, dohServices, presetSeeds });
        else await current.setNetworkMode(mode, dohUrl, force);
      } else await current.setNetworkMode(mode);
      if (currentVisit() === visit) {
        if (mode === 'doh') Keyboard.dismiss();
        setChange(undefined);
      }
    } catch (error) {
      if (currentVisit() === visit)
        setChange({ phase: 'failed', visit, draft: dohDraft, message: errorMessage(error) });
    }
  };
  const requestMode = async (mode: NetworkMode) => {
    const visit = readyVisit();
    if (!visit) return;
    const current = committed.current.runtime;
    if (mode === 'doh' || (mode === 'proxy' && !current.activeProfile)) {
      let settings = current.proxyState;
      if (current.applyStatus === 'failed') {
        setChange({ phase: 'reading', visit });
        const saved = await current.readNetworkSettingsForEdit();
        if (currentVisit() !== visit) return;
        if (!saved) return setChange(undefined);
        settings = saved;
      }
      if (mode === 'proxy') {
        setChange(undefined);
        openPage({ page: 'proxies', intent: 'enable' });
      } else setChange({ phase: 'choosing', visit, draft: createDohDraft(settings) });
      return;
    }
    if (mode === 'system' && current.canResetDamagedConfiguration) {
      AppDialog.confirm(
        '重置代理配置？',
        '将清除损坏的代理配置并恢复跟随系统。之后可以重新添加代理。',
        { text: '重置', style: 'destructive', onPress: () => void choose('system', visit, true) },
        { signal: visit }
      );
    } else void choose(mode, visit);
  };
  const status = failed ? '连接状态待确认' : loading ? '正在读取网络设置' : systemNetworkLabel(type);
  let dohSubtitle;
  if (failed) dohSubtitle = status;
  else if (runtime.effectiveMode === 'proxy') dohSubtitle = '应用后将停用当前代理';
  else if (savedUrl) dohSubtitle = `${paused ? 'VPN 连接中，已暂停' : '当前服务'} · ${dohName}`;
  const applyError = busy ? '' : active?.phase === 'failed' ? active.message : runtime.applyError;
  const showDiagnostics = !loading && !failed;
  const visible = focused && showDiagnostics;
  const connectivity = useConnectivityTest({
    target: visible ? target : null,
    recordDohCheck:
      selected === 'doh' && runtime.effectiveMode === 'doh' && runtime.applyStatus === 'applied' && !measureBlock,
    fetcher: runtime.networkProxyFetcher,
    disabled: busy,
    canStart: () => !!readyVisit()
  });

  return (
    <>
      <ScrollView
        style={styles.page}
        contentContainerStyle={styles.content}
        stickyHeaderIndices={connectivity.testing ? [1] : undefined}
        testID="network-settings"
      >
        <View style={styles.sections}>
          <Section title="网络模式" status={status} busy={busy}>
            {modeRows.map((row) => (
              <ChoiceRow
                key={row.id}
                icon={row.icon}
                title={row.title}
                description={row.id === 'doh' && dohDescription ? dohDescription : row.description}
                opens={row.id === 'doh' ? '选择 DoH 服务' : row.id === 'proxy' && !profile ? '管理代理' : undefined}
                selected={!failed && selected === row.id}
                disabled={busy}
                onPress={() => void requestMode(row.id)}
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
            <Text accessibilityRole="alert" style={[styles.error, styles.pageError]}>
              {applyError}
            </Text>
          ) : null}
          <Section title="诊断" separated />
        </View>
        {/* ScrollView moves its sticky child's style to a wrapper. Keep the row layout inside. */}
        {visible && <View>{connectivity.header}</View>}
        {visible && connectivity.results}
        <View>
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
        </View>
      </ScrollView>
      {active && dohDraft && preview && (
        <DohServiceSheet
          visit={active.visit}
          draft={dohDraft}
          subtitle={dohSubtitle}
          busy={busy}
          measureBlock={measureBlock}
          measuring={measuring}
          recommendation={recommendation}
          onMeasure={() => {
            if (!target || readyVisit() !== active.visit || measureBlock || dohDraft.panel) return;
            const draft = active.draft ?? dohDraft;
            setChange(
              measuring
                ? { phase: 'choosing', visit: active.visit, draft: dohDraft }
                : { phase: 'measuring', visit: active.visit, draft, run: { target, settings: draft } }
            );
          }}
          canApply={canApplyDoh}
          preview={preview}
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
            const displayed = displayedDraft(current.draft, recommendation);
            const next = edit?.(displayed);
            // Browsing and the VPN preference do not change the measured providers.
            // Keep the original manual selection until the suggestion is applied.
            if (
              next &&
              ((current.phase === 'measuring' && !next.panel) || (current.phase === 'recommended' && recommendation)) &&
              next.dohUrl === displayed.dohUrl &&
              next.echUrl === displayed.echUrl &&
              next.dohServices === current.draft.dohServices &&
              next.presetSeeds === current.draft.presetSeeds
            ) {
              setChange({ ...current, draft: { ...next, dohUrl: current.draft.dohUrl, echUrl: current.draft.echUrl } });
            } else setChange(next && { phase: 'choosing', visit: current.visit, draft: next });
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
