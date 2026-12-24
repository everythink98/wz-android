import * as SecureStore from 'expo-secure-store';
import { NativeModules } from 'react-native';
import type { Source } from '@/domain/forum/sourceCatalog';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { getReadNetworkRuntimeSnapshot, publishReadNetworkRuntimeRotation } from './readNetworkRuntime';
import { withAbortableTimeout } from './request';

export const NETWORK_PROXY_STORAGE_KEY = 'network-proxy-settings';
export const MAX_NETWORK_PROXY_PROFILES = 10;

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

export type NetworkProxyState = {
  enabled: boolean;
  activeId: string | null;
  profiles: NetworkProxyProfile[];
  dohUrl?: string;
  forceDoh?: boolean;
};

export type NetworkMode = 'system' | 'proxy' | 'doh';
export type NetworkRoute = NetworkProxyProfile | { protocol: 'doh'; endpoint: string };

export function normalizeDohUrl(value: unknown) {
  const text = cleanText(value);
  if (text.length <= 512 && /^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(text)) {
    try {
      const url = new URL(text);
      if (url.hostname && !url.username && !url.password && url.port !== '0' && url.href.length <= 512) return url.href;
    } catch {
      // A malformed URL must not turn an encrypted route into system DNS.
    }
  }
  throw new Error('请填写有效的 HTTPS 地址，不含账号、查询参数或片段。');
}

export type NetworkProxyApplyStatus = 'loading' | 'disabled' | 'applying' | 'applied' | 'failed';

type NetworkProxyStatus = {
  ok: boolean;
  port?: number;
  message?: string;
};

export type NativeNetworkProxyModule = {
  getSystemNetworkType?: () => Promise<unknown>;
  getDefaultWebViewUserAgent?: () => Promise<unknown>;
  acknowledgeReadNetworkRuntimeApply?: (
    traceId: string,
    previousGeneration: number,
    generation: number
  ) => Promise<boolean>;
  applyProxy?: (profile: NetworkRoute | null) => Promise<NetworkProxyStatus>;
  normalizeProxyDnsName?: (host: string) => string | null;
  clearManagedLoginCookies?: (source: string) => Promise<unknown>;
  readManagedCookieHeader?: (exactUrl: string) => Promise<unknown>;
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

export function normalizeNetworkProxyState(value: unknown): NetworkProxyState {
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
  if (input.forceDoh !== undefined && (typeof input.forceDoh !== 'boolean' || input.dohUrl === undefined))
    throw new InvalidSavedNetworkProxyStateError();
  return {
    ...(input.dohUrl !== undefined ? { dohUrl: normalizeDohUrl(input.dohUrl) } : {}),
    ...(input.forceDoh ? { forceDoh: true } : {}),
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

export function activeNetworkRoute(state: NetworkProxyState, systemNetwork?: string): NetworkRoute | null {
  if (state.dohUrl && networkMode(state, systemNetwork) === 'doh') return { protocol: 'doh', endpoint: state.dohUrl };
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

const systemNetworkLabels = new Map<string, string>([
  ['vpn', 'VPN（按系统分流规则连接）'],
  ['wifi', 'Wi-Fi'],
  ['cellular', '移动网络'],
  ['ethernet', '以太网'],
  ['offline', '未连接'],
  ['unknown', '暂时无法识别']
]);

export async function readSystemNetworkType(module = networkProxyNativeModule()) {
  if (!module?.getSystemNetworkType) return undefined;
  const value = await withAbortableTimeout(module.getSystemNetworkType(), { timeoutMs: 3_000 }).catch(() => undefined);
  return typeof value === 'string' ? value : undefined;
}

export function systemNetworkLabel(type?: string) {
  return type && systemNetworkLabels.get(type);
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
  const currentGeneration = getReadNetworkRuntimeSnapshot().generation;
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
        !Number.isSafeInteger(result.previousGeneration) ||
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
