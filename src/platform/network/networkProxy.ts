import * as SecureStore from 'expo-secure-store';
import { NativeModules } from 'react-native';
import { sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { currentReadNetworkRuntimeGeneration, publishReadNetworkRuntimeRotation } from './readNetworkRuntime';
import { withAbortableTimeout } from './request';
import {
  dohCandidates,
  dohRoute,
  normalizeDohSettings,
  type DohCandidate,
  type DohSettings,
  type DohRoute
} from './dohSettings';
export { normalizeDohUrl } from './dohSettings';

export const NETWORK_PROXY_STORAGE_KEY = 'network-proxy-settings';
const MAX_NETWORK_PROXY_PROFILES = 10;

export type NetworkProxyProtocol = 'http' | 'socks5';
type ReadNetworkRuntimeRecoveryResult = {
  ok: boolean;
  rotated: boolean;
  previousGeneration: number;
  generation: number;
  canceledQueued: number;
  canceledRunning: number;
};

type ReadNetworkGenerationLease = {
  retained: boolean;
  generation: number;
};

export type NetworkProxyProfile = {
  id: string;
  name: string;
  protocol: NetworkProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
};

export type NetworkProxyState = DohSettings & {
  enabled: boolean;
  activeId: string | null;
  profiles: NetworkProxyProfile[];
};

export type NetworkMode = 'system' | 'proxy' | 'doh';
export type NetworkRoute = NetworkProxyProfile | DohRoute;

type NetworkProxyApplyStatus = 'loading' | 'disabled' | 'applying' | 'applied' | 'failed';

type NetworkProxyStatus = {
  ok: boolean;
  port?: number;
  message?: string;
};

export type LinuxDoPageEntry = 'credit-page' | 'cdk-page' | 'forum-page';
export type LinuxDoPageAction = 'page-nav' | 'page-start' | 'page-end' | 'page-error' | 'page-return';

type DohSample = { successes: number; ms: number };
type SiteReply = { code: number; ms: number };
type DohMeasurements<Sample = DohSample> = {
  address: Sample;
  ech: Sample;
  rounds: number;
  connectedSites: number;
  sites?: Record<Source, SiteReply>;
  comparison?: {
    decision: 'keep' | 'coverage' | 'latency' | 'same';
    sites: Record<Source, SiteReply | null>;
  };
  skipped?: boolean;
};
export type DohRecommendation = DohMeasurements & {
  dohUrl: string;
  echUrl: string;
};

export type NativeNetworkProxyModule = {
  beginDohSiteCheck?: (id: string) => void;
  finishDohSiteCheck?: (id: string, transportFailures: number) => void;
  measureDohServices?: (
    id: string,
    services: DohCandidate[]
  ) => Promise<DohMeasurements<DohSample & { index: number }>>;
  cancelDohMeasurement?: (id: string) => void;
  openLinuxDoPage?: (id: string, entry: LinuxDoPageEntry) => void;
  closeLinuxDoPage?: (id: string) => void;
  recordLinuxDoPage?: (id: string, resource: string, action: LinuxDoPageAction) => void;
  getSystemNetworkType?: () => Promise<unknown>;
  getSystemNetworkState?: () => Promise<unknown>;
  getDefaultWebViewUserAgent?: () => Promise<unknown>;
  acknowledgeReadNetworkRuntimeApply?: (
    traceId: string,
    previousGeneration: number,
    generation: number
  ) => Promise<boolean>;
  applyProxy?: (profile: NetworkRoute | null) => Promise<NetworkProxyStatus>;
  awaitProxyWebView?: () => Promise<boolean>;
  normalizeProxyDnsName?: (host: string) => string | null;
  recoverForumReadChannel?: (
    source: Source,
    expectedGeneration: number,
    traceId: string
  ) => Promise<ReadNetworkRuntimeRecoveryResult>;
  releaseReadNetworkGeneration?: (generation: number) => Promise<boolean>;
  retainReadNetworkGeneration?: (generation: number) => Promise<ReadNetworkGenerationLease>;
};

const readNetworkRuntimeRecoveries = new Map<number, Promise<ReadNetworkRuntimeRecoveryResult>>();

type ReadNetworkRuntimeRecoveryOptions = {
  module?: NativeNetworkProxyModule;
  trace?: DiagnosticTrace;
};

export function createEmptyNetworkProxyState(): NetworkProxyState {
  return {
    enabled: false,
    activeId: null,
    profiles: []
  };
}

function cleanText(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanProtocol(value: unknown): NetworkProxyProtocol {
  return value === 'socks5' ? 'socks5' : 'http';
}

function cleanPort(value: unknown) {
  const port = typeof value === 'number' ? value : Number(String(value || '').trim());
  return Number.isInteger(port) ? port : 0;
}

function isInvalidIpv4Literal(value: string) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) && value.split('.').some((part) => Number(part) > 255);
}

function isIpv6Literal(literal: string) {
  const [left, right, extra] = literal.split('::');
  if (extra !== undefined) return false;
  const groups = [...(left ? left.split(':') : []), ...(right ? right.split(':') : [])];
  const last = groups.at(-1);
  const ipv4Tail = last?.includes('.') ? last : undefined;
  if (ipv4Tail) {
    if (
      !literal.endsWith(`:${ipv4Tail}`) ||
      !/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ipv4Tail) ||
      isInvalidIpv4Literal(ipv4Tail)
    ) {
      return false;
    }
    groups.pop();
  }
  const groupCount = groups.length + (ipv4Tail ? 2 : 0);
  return (
    groups.every((group) => /^[\da-f]{1,4}$/i.test(group)) && (right === undefined ? groupCount === 8 : groupCount < 8)
  );
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeProfileFields(input: Partial<NetworkProxyProfile>, allowEmptyPassword: boolean) {
  return {
    name: cleanText(input.name),
    protocol: cleanProtocol(input.protocol),
    host: cleanText(input.host),
    port: cleanPort(input.port),
    username: cleanText(input.username) || undefined,
    password: typeof input.password === 'string' && (allowEmptyPassword || input.password) ? input.password : undefined
  };
}

function cleanProfile(value: unknown): NetworkProxyProfile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Partial<NetworkProxyProfile>;
  const id = cleanText(input.id);
  return id ? { id, ...normalizeProfileFields(input, true) } : null;
}

function normalizeNetworkProxyState(value: unknown): NetworkProxyState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return createEmptyNetworkProxyState();
  }
  const input = value as Partial<NetworkProxyState>;
  const seen = new Set<string>();
  const profiles = (Array.isArray(input.profiles) ? input.profiles : [])
    .map(cleanProfile)
    .filter((profile): profile is NetworkProxyProfile => Boolean(profile))
    .filter((profile) => {
      if (seen.has(profile.id)) {
        return false;
      }
      seen.add(profile.id);
      return true;
    })
    .slice(0, MAX_NETWORK_PROXY_PROFILES);
  const activeId = cleanText(input.activeId);
  const hasActive = activeId && profiles.some((profile) => profile.id === activeId);
  if (input.enabled && input.dohUrl !== undefined) throw new InvalidSavedNetworkProxyStateError();
  return {
    ...normalizeDohSettings(input),
    enabled: Boolean(input.enabled && hasActive),
    activeId: hasActive ? activeId : null,
    profiles
  };
}

function savedNetworkProxyProfileErrors(profile: Partial<NetworkProxyProfile>) {
  const errors: Partial<Record<keyof NetworkProxyProfile, string>> = {};
  const name = cleanText(profile.name);
  const host = cleanText(profile.host);
  const port = cleanPort(profile.port);
  const username = cleanText(profile.username);
  const password = typeof profile.password === 'string' ? profile.password : '';
  if (!name) {
    errors.name = '请填写名称';
  } else if (name.length > 32) {
    errors.name = '名称不能超过 32 个字';
  }
  if (profile.protocol !== 'http' && profile.protocol !== 'socks5') {
    errors.protocol = '请选择代理类型';
  }
  if (!host) {
    errors.host = '请填写服务器';
  } else if (isInvalidIpv4Literal(host)) {
    errors.host = '服务器 IP 格式不正确';
  } else if (/^https?:\/\//i.test(host) || host.includes('/') || host.includes('@')) {
    errors.host = '服务器只填 IP 或域名';
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.port = '端口必须是 1-65535';
  }
  if (username.length > 255) {
    errors.username = '用户名不能超过 255 个字';
  }
  if (password.length > 255) {
    errors.password = '密码不能超过 255 个字';
  }
  return errors;
}

function proxyConnectionHost(host: string, native = networkProxyNativeModule()): string | null {
  if (/[\s\\/?#@%]/u.test(host)) return null;
  if (host.includes(':')) {
    const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    return isIpv6Literal(literal) ? host : null;
  }
  try {
    const parsed = new URL(`http://${host}/`).hostname;
    const ascii = /[^\x20-\x7e]/u.test(parsed) ? native?.normalizeProxyDnsName?.(parsed) : parsed;
    if (!ascii) return null;
    const labels = ascii.replace(/\.$/, '');
    if (/^\d+\.\d+\.\d+\.\d+$/.test(labels)) return host === labels ? labels : null;
    return labels.length <= 253 &&
      labels.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
      ? ascii
      : null;
  } catch {
    return null;
  }
}

export function validateNetworkProxyProfile(profile: Partial<NetworkProxyProfile>) {
  // Older profiles remain readable and editable without rewriting stored configuration.
  const errors = savedNetworkProxyProfileErrors(profile);
  if (!errors.host && !proxyConnectionHost(cleanText(profile.host))) errors.host = '服务器只填 IP 或域名';
  if (profile.protocol === 'socks5') {
    const encoder = new TextEncoder();
    if (encoder.encode(cleanText(profile.username)).length > 255) errors.username = '用户名不能超过 255 字节';
    if (encoder.encode(profile.password || '').length > 255) errors.password = '密码不能超过 255 字节';
  }
  return errors;
}

export function activeNetworkProxyProfile(state: NetworkProxyState) {
  return state.activeId ? state.profiles.find((profile) => profile.id === state.activeId) || null : null;
}

export function networkMode(state: NetworkProxyState, systemNetwork?: string): NetworkMode {
  if (state.enabled) return 'proxy';
  return state.dohUrl && (systemNetwork !== 'vpn' || state.forceDoh) ? 'doh' : 'system';
}

export const NETWORK_UNCONFIRMED_MESSAGE = '暂时无法确认系统网络是否使用 VPN，请重试或选择其他网络模式。';

export function needsVpnConfirmation(state: NetworkProxyState) {
  return networkMode(state) === 'doh' && !state.forceDoh;
}

// null applies the system route. undefined withholds the route until VPN priority is known.
export function activeNetworkRoute(state: NetworkProxyState, systemNetwork?: string): NetworkRoute | null | undefined {
  if (systemNetwork === 'unknown' && needsVpnConfirmation(state)) return undefined;
  if (state.dohUrl && networkMode(state, systemNetwork) === 'doh') return dohRoute(state);
  return state.enabled ? activeNetworkProxyProfile(state) : null;
}

function sameNetworkProxyProfile(left: NetworkProxyProfile, right: NetworkProxyProfile) {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.protocol === right.protocol &&
    left.host === right.host &&
    left.port === right.port &&
    left.username === right.username &&
    left.password === right.password
  );
}

export type ProfileEdit = { kind: 'save'; profile: NetworkProxyProfile } | { kind: 'select' | 'delete'; id: string };

export function editNetworkProxyProfiles(state: NetworkProxyState, edit: ProfileEdit) {
  if (edit.kind !== 'save') {
    if (!state.profiles.some((profile) => profile.id === edit.id)) return state;
    if (edit.kind === 'delete') return removeNetworkProxyProfile(state, edit.id);
    return state.activeId === edit.id ? state : { ...state, activeId: edit.id };
  }

  const { profile } = edit;
  const existing = state.profiles.find((item) => item.id === profile.id);
  if (existing && state.activeId && sameNetworkProxyProfile(existing, profile)) return state;
  if (!existing && state.profiles.length >= MAX_NETWORK_PROXY_PROFILES) {
    throw new Error(`最多保存 ${MAX_NETWORK_PROXY_PROFILES} 个代理。`);
  }
  const profiles = existing
    ? state.profiles.map((item) => (item === existing ? profile : item))
    : [...state.profiles, profile];
  return { ...state, activeId: state.activeId || profile.id, profiles };
}

export function removeNetworkProxyProfile(state: NetworkProxyState, id: string) {
  const deletingActive = state.activeId === id;
  return normalizeNetworkProxyState({
    ...state,
    enabled: deletingActive ? false : state.enabled,
    activeId: deletingActive ? null : state.activeId,
    profiles: state.profiles.filter((profile) => profile.id !== id)
  });
}

export function networkProxySummary(state: NetworkProxyState, applyError = '', confirmedMode?: NetworkMode) {
  const active = activeNetworkProxyProfile(state);
  if (applyError) {
    if (confirmedMode === 'doh') return '网络异常 · 上次使用 DoH + ECH';
    if (confirmedMode === 'system') return '代理异常 · 上次跟随系统';
    if (confirmedMode === 'proxy') return '代理异常 · 上次使用应用代理';
    return networkMode(state) === 'doh' ? 'DoH + ECH 异常' : '代理异常';
  }
  if (confirmedMode === 'system') return state.dohUrl ? 'VPN · DoH 已暂停' : '跟随系统';
  if (state.forceDoh) return '强制 DoH + ECH';
  if (networkMode(state) === 'doh') return 'DoH + ECH';
  if (!state.enabled || !active) {
    return '未启用';
  }
  return `${active.protocol.toUpperCase()} · ${active.host}:${active.port}`;
}

type NetworkProxyAdmission =
  { reason: null; message: '' } | { reason: 'network_error' | 'missing_credential' | 'not_ready'; message: string };

export function networkProxyAdmission(
  state: NetworkProxyState,
  status: NetworkProxyApplyStatus,
  error = '',
  systemNetwork?: string
): NetworkProxyAdmission {
  switch (status) {
    case 'loading':
      return { reason: 'not_ready', message: '代理状态读取中。' };
    case 'applying':
      return { reason: 'not_ready', message: '代理状态切换中。' };
    case 'failed':
      return { reason: 'network_error', message: error || '代理状态不确定，请重新应用代理设置。' };
    case 'disabled':
    case 'applied':
      if (state.enabled && !activeNetworkProxyProfile(state)) {
        return { reason: 'missing_credential', message: '代理未选择。' };
      }
      if ((networkMode(state, systemNetwork) !== 'system') !== (status === 'applied'))
        return { reason: 'not_ready', message: '网络设置未生效。' };
      return { reason: null, message: '' };
  }
}

function networkProxyNativeModule() {
  return NativeModules?.NetworkProxyModule as NativeNetworkProxyModule | undefined;
}

// The visible page owns the next host's DNS lookup until it unmounts.
export function openLinuxDoPage(id: string, entry: LinuxDoPageEntry) {
  const module = networkProxyNativeModule();
  if (!module?.openLinuxDoPage || !module.closeLinuxDoPage) return;
  module.openLinuxDoPage(id, entry);
  return () => module.closeLinuxDoPage?.(id);
}

export function recordLinuxDoPage(id: string, resource: string, action: LinuxDoPageAction) {
  networkProxyNativeModule()?.recordLinuxDoPage?.(id, resource, action);
}

const systemNetworkLabels = new Map<string, string>([
  ['vpn', 'VPN（按系统分流规则连接）'],
  ['wifi', 'Wi-Fi'],
  ['cellular', '移动网络'],
  ['ethernet', '以太网'],
  ['offline', '未连接'],
  ['unknown', '暂时无法识别']
]);

export type SystemNetwork = { type: string; identity?: string };

export const SYSTEM_NETWORK_TIMEOUT_MS = 3_000;

export async function readSystemNetwork(module = networkProxyNativeModule()): Promise<SystemNetwork | undefined> {
  // Only older bridges without either query are exempt from VPN detection.
  const query = module?.getSystemNetworkState ?? module?.getSystemNetworkType;
  if (!query) return undefined;
  const value = await withAbortableTimeout(() => query.call(module), { timeoutMs: SYSTEM_NETWORK_TIMEOUT_MS }).catch(
    () => null
  );
  const network = typeof value === 'string' ? { type: value } : value;
  if (
    !network ||
    typeof network !== 'object' ||
    !('type' in network) ||
    typeof network.type !== 'string' ||
    !systemNetworkLabels.has(network.type)
  )
    return { type: 'unknown' };
  const identity = 'identity' in network && typeof network.identity === 'string' ? network.identity : undefined;
  return { type: network.type, identity };
}

export function systemNetworkLabel(type?: string) {
  return type && systemNetworkLabels.get(type);
}

let nextDohMeasurement = 0;

// The native owner binds the check to the current route and network. Older
// installations can still run the manual tests without recording evidence.
export function beginDohSiteCheck(module = networkProxyNativeModule()) {
  if (!module?.beginDohSiteCheck || !module.finishDohSiteCheck) return;
  const id = 'doh-site-' + ++nextDohMeasurement;
  try {
    module.beginDohSiteCheck(id);
  } catch {
    return;
  }
  return (transportFailures: number) => {
    try {
      module.finishDohSiteCheck?.(id, transportFailures);
    } catch {
      // The test results remain valid if this optional bridge has gone away.
    }
  };
}

// Only surface fixed messages. A provider's native error may include a private endpoint.
export function dohMeasurementError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'E_DOH_NETWORK':
      return '网络已切换或不可用，请在未连接 VPN 时重试。';
    case 'E_DOH_NO_PAIR':
      return '本轮没有组合通过全部站点连接和 ECH 验证，已保留原选择。';
    case 'E_DOH_TIMEOUT':
      return '优选超时，已保留原选择。';
    case 'E_DOH_CANCELLED':
      return '已取消优选。';
    default:
      return '优选失败，已保留原选择，请稍后重试。';
  }
}

export async function measureDohServices(
  settings: DohSettings,
  signal: AbortSignal,
  module = networkProxyNativeModule()
): Promise<DohRecommendation> {
  const measure = module?.measureDohServices;
  const cancel = module?.cancelDohMeasurement;
  if (!measure || !cancel) throw new Error('DoH measurement unavailable');
  const services = dohCandidates(settings);
  const id = 'doh-' + ++nextDohMeasurement;
  const result = await withAbortableTimeout(
    async (owner) => {
      const stop = () => cancel(id);
      owner.addEventListener('abort', stop);
      try {
        return await measure(id, services);
      } finally {
        owner.removeEventListener('abort', stop);
      }
    },
    { signal }
  );
  const { address, ech, rounds, connectedSites, sites, comparison } = result;
  const validReply = (row: SiteReply | null | undefined): row is SiteReply =>
    !!row &&
    Number.isInteger(row.code) &&
    row.code >= 100 &&
    row.code <= 599 &&
    Number.isInteger(row.ms) &&
    row.ms >= 0;
  // An earlier native implementation can still return a partial recommendation.
  if (Number.isInteger(connectedSites) && connectedSites >= 0 && connectedSites < sourceValues.length) {
    throw Object.assign(new Error('Incomplete site coverage'), { code: 'E_DOH_NO_PAIR' });
  }
  if (
    rounds !== 3 ||
    connectedSites !== sourceValues.length ||
    (sites !== undefined &&
      !sourceValues.every((source) => {
        const row = sites?.[source];
        return validReply(row) && ((row.code >= 200 && row.code < 400) || row.code === 401 || row.code === 403);
      })) ||
    (comparison !== undefined &&
      (!sites ||
        !['keep', 'coverage', 'latency', 'same'].includes(comparison?.decision) ||
        !sourceValues.every((source) => {
          const row = comparison.sites?.[source];
          return row === null || validReply(row);
        }))) ||
    ![address, ech].every(
      (sample) =>
        Number.isInteger(sample?.index) &&
        !!services[sample.index] &&
        Number.isInteger(sample.successes) &&
        sample.successes > rounds / 2 &&
        sample.successes <= rounds &&
        Number.isFinite(sample.ms) &&
        sample.ms >= 0
    )
  )
    throw new Error('Invalid DoH measurement');
  const dohUrl = services[address.index].endpoint;
  const echUrl = services[ech.index].endpoint;
  return {
    dohUrl,
    // Equality is a measurement result, not a request to follow future edits.
    echUrl,
    ...(sites ? { sites } : {}),
    ...(comparison ? { comparison } : {}),
    ...(result.skipped === true ? { skipped: true } : {}),
    rounds,
    connectedSites,
    address: { successes: address.successes, ms: Math.round(address.ms) },
    ech: { successes: ech.successes, ms: Math.round(ech.ms) }
  };
}

export class InvalidSavedNetworkProxyStateError extends Error {
  constructor() {
    super('代理配置已损坏，请重新保存或删除该配置。');
  }
}

export async function loadNetworkProxyState() {
  const raw = await SecureStore.getItemAsync(NETWORK_PROXY_STORAGE_KEY);
  if (raw === null) {
    return createEmptyNetworkProxyState();
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const input = value as Partial<NetworkProxyState>;
    if (
      typeof input.enabled !== 'boolean' ||
      (input.activeId !== null && typeof input.activeId !== 'string') ||
      !Array.isArray(input.profiles) ||
      input.profiles.length > MAX_NETWORK_PROXY_PROFILES ||
      input.profiles.some(
        (profile) =>
          !profile ||
          typeof profile !== 'object' ||
          Array.isArray(profile) ||
          typeof profile.id !== 'string' ||
          !profile.id.trim() ||
          typeof profile.port !== 'number' ||
          (profile.username !== undefined && typeof profile.username !== 'string') ||
          (profile.password !== undefined && typeof profile.password !== 'string') ||
          Object.keys(savedNetworkProxyProfileErrors(profile)).length > 0
      ) ||
      new Set(input.profiles.map((profile) => profile.id.trim())).size !== input.profiles.length
    )
      throw new Error();
    const state = normalizeNetworkProxyState(input);
    if (input.enabled && !state.enabled) throw new Error();
    return state;
  } catch {
    throw new InvalidSavedNetworkProxyStateError();
  }
}

export async function saveNetworkProxyState(state: NetworkProxyState) {
  const clean = normalizeNetworkProxyState(state);
  await SecureStore.setItemAsync(NETWORK_PROXY_STORAGE_KEY, JSON.stringify(clean));
  return clean;
}

export function waitForPendingWebView(error: unknown, module = networkProxyNativeModule()) {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'E_WEBVIEW_PENDING')
    return module?.awaitProxyWebView?.();
}

export async function applyNetworkProxy(profile: NetworkRoute | null, module = networkProxyNativeModule()) {
  if (!module?.applyProxy) {
    if (profile) {
      throw new Error(profile.protocol === 'doh' ? '当前安装包不支持加密 DNS。' : '当前安装包不支持服务器代理。');
    }
    return { ok: true } satisfies NetworkProxyStatus;
  }
  if (profile && profile.protocol !== 'doh') {
    const host = proxyConnectionHost(profile.host, module);
    if (host && profile.host !== host) profile = { ...profile, host };
  }
  const result = await module.applyProxy(profile);
  if (!result?.ok) {
    throw new Error(result?.message || '代理启动失败');
  }
  return result;
}

export function recoverReadNetworkRuntime(
  source: Source,
  expectedGeneration: number,
  options: ReadNetworkRuntimeRecoveryOptions = {}
) {
  const currentGeneration = currentReadNetworkRuntimeGeneration();
  const trace = options.trace || beginDiagnosticTrace('network', 'rotate-read-runtime', { source });
  const failTrace = (reason: 'invalid_generation' | 'unsupported' | 'invalid_response', generation: number) =>
    finishDiagnosticTrace(trace, 'failure', { source, generation, reason });
  if (!isNonNegativeSafeInt(expectedGeneration) || expectedGeneration > currentGeneration) {
    failTrace('invalid_generation', currentGeneration);
    return Promise.reject(new Error('读取网络运行时 generation 无效'));
  }
  const active = readNetworkRuntimeRecoveries.get(expectedGeneration);
  if (active) {
    finishDiagnosticTrace(trace, 'noop', { source, reason: 'duplicate', generation: expectedGeneration });
    return active;
  }
  const module = options.module || networkProxyNativeModule();
  const acknowledgeReadNetworkRuntimeApply = module?.acknowledgeReadNetworkRuntimeApply;
  if (!module?.recoverForumReadChannel || !acknowledgeReadNetworkRuntimeApply) {
    failTrace('unsupported', expectedGeneration);
    return Promise.reject(new Error('当前安装包不支持读取网络运行时自愈。'));
  }
  const recovery = module
    .recoverForumReadChannel(source, expectedGeneration, trace.traceId)
    .then(async (result) => {
      if (
        !result?.ok ||
        result.previousGeneration !== expectedGeneration ||
        !Number.isSafeInteger(result.generation) ||
        result.generation <= expectedGeneration
      ) {
        failTrace('invalid_response', expectedGeneration);
        throw new Error('读取网络运行时自愈失败');
      }
      publishReadNetworkRuntimeRotation(result.generation, source);
      markDiagnosticStage(trace, 'apply', {
        source,
        state: result.rotated ? 'published' : 'synchronized',
        generation: result.generation,
        queuedCount: result.canceledQueued,
        runningCount: result.canceledRunning
      });
      if (!result.rotated) {
        finishDiagnosticTrace(trace, 'noop', { source, generation: result.generation });
      } else {
        const acknowledged = await acknowledgeReadNetworkRuntimeApply(
          trace.traceId,
          result.previousGeneration,
          result.generation
        ).catch(() => false);
        if (!acknowledged) failTrace('invalid_response', result.generation);
      }
      return result;
    })
    .finally(() => {
      if (readNetworkRuntimeRecoveries.get(expectedGeneration) === recovery) {
        readNetworkRuntimeRecoveries.delete(expectedGeneration);
      }
    });
  readNetworkRuntimeRecoveries.set(expectedGeneration, recovery);
  return recovery;
}

export async function retainReadNetworkRuntimeGeneration(generation: number, module = networkProxyNativeModule()) {
  if (!isNonNegativeSafeInt(generation) || !module?.retainReadNetworkGeneration) {
    return null;
  }
  const lease = await module.retainReadNetworkGeneration(generation);
  if (
    typeof lease?.retained !== 'boolean' ||
    !isNonNegativeSafeInt(lease.generation) ||
    (lease.retained && lease.generation !== generation)
  ) {
    return null;
  }
  return lease;
}

export async function releaseReadNetworkRuntimeGeneration(generation: number, module = networkProxyNativeModule()) {
  if (!isNonNegativeSafeInt(generation) || !module?.releaseReadNetworkGeneration) {
    return false;
  }
  return module.releaseReadNetworkGeneration(generation);
}

export function createNetworkProxyProfile(input: Partial<NetworkProxyProfile>): NetworkProxyProfile {
  return {
    id: input.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ...normalizeProfileFields(input, false)
  };
}
