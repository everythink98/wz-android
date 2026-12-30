import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import { forumConnectivityResponse } from '@/domain/network/forumConnectivity';
import { bufferedDiagnosticLines } from './diagnosticFileStore';
import { readDiagnosticJournal, type DiagnosticJournalSnapshot } from './nativeDiagnosticJournal';
import { transportErrorStages } from './transportErrors';
import type { NetworkEchStatus } from './nativeReadNetworkDiagnostics';

export type NetworkLogEntry = {
  time: number;
  site: string;
  stage: string;
  result: string;
  failed: boolean;
  ech?: 'encrypted' | 'plain';
};

const echResults: Record<NetworkEchStatus, string> = {
  accepted: '握手域名已加密',
  updated: '已更新 ECH 配置，握手域名已加密',
  plain: '无 ECH 配置，使用普通 HTTPS',
  fallback: '服务器已确认停用 ECH，使用普通 HTTPS',
  unsupported: '不支持该 ECH 配置，使用普通 HTTPS',
  config_timeout: '获取 ECH 配置超时，使用普通 HTTPS'
};

const nativeStages = new Map([
  ['dns-end', 'DNS 解析'],
  ['tls-end', 'TLS 握手'],
  ['ech-end', 'ECH 握手'],
  ['webview-route', '网页请求通道'],
  ['response-headers', 'HTTP 响应'],
  ['connect-failed', '建立连接'],
  ['call-failed', '网络请求'],
  ['request-failed', '发送请求'],
  ['response-failed', '接收响应']
]);
const failures = new Map([
  ['reset', '连接被重置'],
  ['closed', '连接已关闭'],
  ['refused', '连接被拒绝'],
  ['timeout', '超时'],
  ['unreachable', '网络不可达'],
  ['aborted', '连接中断'],
  ['invalid_response', '响应格式不符'],
  ['parse_empty', '资料解析为空'],
  ['verification_required', '网站要求验证'],
  ['network_error', '连接失败'],
  ['login_required', '需要登录'],
  ['identity_changed', '账号身份不匹配'],
  ['permission_denied', '访问被拒绝'],
  ['dns_error', 'DNS 解析失败'],
  ['tls_error', 'TLS 握手失败'],
  ['renderer_gone', '网页进程已停止'],
  ['http_error', 'HTTP 错误']
]);

const verificationResources = new Map([
  ['document', '网站验证页'],
  ['script', '验证页脚本'],
  ['style', '验证页样式'],
  ['other', '验证页资源'],
  ['credit-page', 'LDC 积分页'],
  ['connect-page', 'L 站授权页'],
  ['cdk-page', 'CDK 验证页'],
  ['cdk-post', 'CDK 验证页提交'],
  ['forum-page', '主站验证页'],
  ['forum-post', '主站验证页提交'],
  ['worker-read', 'Service Worker 读取'],
  ['login-prepare', '获取登录凭据'],
  ['login-submit', '登录提交'],
  ['logout-csrf', '获取退出凭据'],
  ['logout', '退出账号']
]);
const pageStages = new Map([
  ['page-open', '打开窗口'],
  ['page-nav', '开始跳转'],
  ['page-start', '进入页面'],
  ['page-end', '页面已加载'],
  ['page-error', '页面加载失败'],
  ['page-return', '返回主站'],
  ['page-close', '关闭窗口']
]);
const documentStages = new Map([
  ['response-headers', '收到响应头'],
  ['response-body-end', '页面正文已接收'],
  ['response-failed', '接收页面失败']
]);
const webRoutes = new Map([
  ['form', '原生通道 · 网页表单'],
  ['fetch', '原生通道 · fetch'],
  ['xhr', '原生通道 · XHR'],
  ['chunks', '原生通道 · 分块提交'],
  ['cors', '原生通道 · 跨域提交'],
  ['browser', '浏览器提交'],
  ['delegated', '已交给浏览器，尚未确认建连'],
  ['gateway-h1', '网页双 TLS 握手成功 · HTTP/1.1'],
  ['gateway-h2', '网页双 TLS 握手成功 · HTTP/2'],
  ['blocked', '已阻止提交']
]);
const verificationFailures = new Map([
  ['dns', 'DNS 解析失败'],
  ['tls', 'TLS 握手失败'],
  ['redirect', '无法处理跳转'],
  ['response', '响应格式不符'],
  ['body', '读取响应中断'],
  ['transport', '网络请求失败'],
  ['http', '网站响应错误']
]);
const dnsQueryKinds = new Map([
  ['address', 'IP 地址'],
  ['https', 'HTTPS 记录']
]);

const initializationResults = new Map([
  ['challenge', '网页验证尚未完成'],
  ['page', '网页未显示账号状态'],
  ['initialization', '未等到初始化成功响应'],
  ['cookies', '浏览器会话尚未同步'],
  ['guest', '网页显示未登录'],
  ['initialized', '网页会话已就绪'],
  ['recheck', '已有会话可复核']
]);

const accountStages = new Map([
  ['getAccountOverview', '我的资料'],
  ['getAccountLedger', '账户流水'],
  ['attendance', '签到榜'],
  ['getUserProfile', '账号资料']
]);

export const NETWORK_LOG_LIMIT = 80;
export type NetworkLog = Record<'all' | 'failed' | 'ech', NetworkLogEntry[]>;
export type NetworkLogResult = NetworkLog & { status: DiagnosticJournalSnapshot['status'] | 'incomplete' };

// Keep each filter independently. Stable sorting preserves native then JS arrival order for ties.
function keepNewest(rows: NetworkLogEntry[]) {
  rows.sort((a, b) => b.time - a.time);
  if (rows.length > NETWORK_LOG_LIMIT) rows.length = NETWORK_LOG_LIMIT;
}

// A probe's transport receipt identifies the request. Its final receipt identifies
// the site and interprets the response body. Both must match the native headers.
function probeKey(event: Record<string, unknown>, field: 'requestId' | 'source') {
  const { status, appSessionId, traceId } = event;
  const identity = event[field];
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) return;
  if (typeof appSessionId !== 'string' || !appSessionId || typeof traceId !== 'string' || !traceId) return;
  if (typeof identity !== 'string' || !identity) return;
  return JSON.stringify([appSessionId, traceId, status, identity]);
}

function networkLogEntries(journal: DiagnosticJournalSnapshot, buffered: string): NetworkLogResult {
  const nativeEntries: NetworkLog = { all: [], failed: [], ech: [] };
  const jsEntries: NetworkLog = { all: [], failed: [], ech: [] };
  const probeRequests = new Set<string>();
  const classifiedProbes = new Set<string>();
  const pending = new Set(buffered.split('\n').filter(Boolean));
  let incomplete = journal.health.incomplete === true;
  function append(rows: NetworkLogEntry[], entry: NetworkLogEntry) {
    rows.push(entry);
    if (rows.length === 2 * NETWORK_LOG_LIMIT) keepNewest(rows);
  }
  function collect(lines: string, native: boolean) {
    const entries = native ? nativeEntries : jsEntries;
    function add(entry: NetworkLogEntry) {
      append(entries.all, entry);
      if (entry.failed) append(entries.failed, entry);
      if (entry.ech !== undefined) append(entries.ech, entry);
    }
    for (let start = 0; start < lines.length;) {
      const end = lines.indexOf('\n', start);
      const line = lines.slice(start, end === -1 ? lines.length : end);
      start = end === -1 ? lines.length : end + 1;
      if (!line) continue;
      if (!native && pending.size) pending.delete(line);
      try {
        const event = JSON.parse(line);
        if (!native && event?.area === 'network' && event.operation === 'test' && event.phase === 'transport') {
          const key = probeKey(event, 'requestId');
          if (key && event.state === 'finish') probeRequests.add(key);
          continue;
        }
        if (!event || typeof event.source !== 'string' || !Object.hasOwn(sourceCatalog, event.source)) continue;
        const site =
          event.resource === 'store-api'
            ? '士多商城'
            : event.resource === 'store-auth'
              ? '士多登录'
              : sourceCatalog[event.source as Source].label;
        const httpStatus =
          Number.isInteger(event.status) && event.status >= 100 && event.status <= 599 ? event.status : 0;
        const http = httpStatus ? `HTTP ${httpStatus}` : '';
        if (native) {
          if (event.diagnosticKind !== 'network' || event.operation !== 'request' || event.outcome === 'canceled')
            continue;
          if (event.phase === 'response-headers' && event.outcome !== 'failure') {
            const key = probeKey(event, 'source');
            const request = probeKey(event, 'requestId');
            if (key && request && classifiedProbes.has(key) && probeRequests.has(request)) continue;
          }
          const verification = event.phase === 'verification-failed';
          const resource = verificationResources.get(event.resource);
          const time = event.timeMs;
          if (!Number.isSafeInteger(time) || time <= 0 || time > 8.64e15) continue;
          if (resource && Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0) {
            const page = event.phase === 'webview-route' ? pageStages.get(event.webRoute) : undefined;
            const document = documentStages.get(event.phase);
            if (page || document) {
              const result = page
                ? `${page} · 开窗后 ${event.elapsedMs} ms`
                : [document, http, `${event.elapsedMs} ms`].filter(Boolean).join(' · ');
              add({
                time,
                site,
                stage: resource,
                result,
                failed: event.outcome === 'failure' || httpStatus >= 400
              });
              continue;
            }
          }
          let stage = verification ? resource : nativeStages.get(event.phase);
          if (event.phase === 'response-headers' && resource) stage = resource;
          if (!stage) continue;
          if (event.phase === 'webview-route') {
            const result = webRoutes.get(event.webRoute);
            if (result) add({ time: event.timeMs, site, stage, result, failed: event.webRoute === 'blocked' });
            continue;
          }
          if (verification) {
            const failure = verificationFailures.get(event.verificationFailure);
            if (!failure || event.outcome !== 'failure') continue;
            const query = event.verificationFailure === 'dns' && dnsQueryKinds.get(event.dnsQuery);
            const precise = transportErrorStages.get(event.transportError);
            const reason = query ? `${failure}（${query}）` : precise ? `${precise}失败` : failure;
            const detail = http || failures.get(event.socketFailure);
            const duration =
              Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0 ? `${event.elapsedMs} ms` : '';
            add({
              time: event.timeMs,
              site,
              stage,
              result: [reason, detail, event.localGateway502 === true && '本地 502', duration]
                .filter(Boolean)
                .join(' · '),
              failed: true
            });
            continue;
          }
          if (event.phase === 'ech-end') {
            if (event.outcome !== 'success' && event.outcome !== 'noop') continue;
            const encrypted = event.outcome === 'success';
            // Older journals only distinguished encrypted and plain handshakes.
            const status = event.echStatus === undefined ? (encrypted ? 'accepted' : 'plain') : event.echStatus;
            if (typeof status !== 'string' || !Object.hasOwn(echResults, status)) continue;
            if (encrypted !== (status === 'accepted' || status === 'updated')) continue;
            const ech = encrypted ? 'encrypted' : 'plain';
            const result = echResults[status as NetworkEchStatus];
            add({ time: event.timeMs, site, stage, result, failed: false, ech });
            continue;
          }
          const failed = event.phase.endsWith('failed') || httpStatus >= 400;
          if (failed && event.errorType === 'UnknownHostException') stage = 'DNS 解析';
          if (failed && ['SSLHandshakeException', 'SSLPeerUnverifiedException'].includes(event.errorType))
            stage = 'TLS 连接';
          if (failed) stage = transportErrorStages.get(event.transportError) ?? stage;
          if (
            event.phase === 'call-failed' &&
            event.transportError === 'CONNECT_FAILED' &&
            Number.isSafeInteger(event.elapsedMs) &&
            event.elapsedMs >= 0
          ) {
            add({ time, site, stage, result: `未能建立 TCP 连接 · ${event.elapsedMs} ms`, failed: true });
            continue;
          }
          const result =
            http ||
            (failed
              ? (failures.get(event.socketFailure) ?? '失败')
              : event.phase === 'tls-end' && ['TLSv1.3', 'TLSv1.2'].includes(event.tlsVersion)
                ? event.tlsVersion
                : '成功');
          add({ time: event.timeMs, site, stage, result, failed });
        } else {
          const time = typeof event.time === 'string' ? Date.parse(event.time) : NaN;
          if (!Number.isFinite(time)) continue;
          if ((event.source === 'linuxdo' || event.source === 'nodeseek') && event.phase === 'finish') {
            if (event.source === 'linuxdo' && event.area === 'credential' && event.operation === 'check') {
              const result = initializationResults.get(event.initializationStage);
              if (result && (event.outcome === 'success' || event.outcome === 'failure')) {
                add({ time, site, stage: '会话初始化', result, failed: event.outcome === 'failure' });
              }
            } else if (event.area === 'session' && event.operation === 'refresh') {
              const stage = '账号核验';
              if (event.outcome === 'failure') {
                add({ time, site, stage, result: failures.get(event.reason) ?? '核验失败', failed: true });
              } else if (event.outcome === 'success') {
                if (event.state === 'confirmed' && event.accountEvidence === 'current-user')
                  add({ time, site, stage, result: '服务端已确认当前账号', failed: false });
                else if (event.state === 'expired' && event.reason === 'login_required')
                  add({ time, site, stage, result: '服务端确认未登录', failed: false });
              }
            }
          }
          const topicReceipt = event.area === 'topic' && event.operation === 'createTopic' && event.phase === 'finish';
          const replyReceipt =
            event.area === 'reply' && event.operation === 'submit' && event.phase === 'parse' && !!event.receiptStatus;
          if (event.source === 'yaohuo' && (topicReceipt || replyReceipt)) {
            const status = event.receiptStatus;
            const action = replyReceipt ? '回复' : '发布';
            const result =
              status === 'posted'
                ? action + '成功'
                : status === 'enqueued'
                  ? '等待审核'
                  : status === 'rejected'
                    ? action + '被拒绝'
                    : '待核对';
            const structure = (
              replyReceipt
                ? [
                    http,
                    event.isJson && 'JSON',
                    ['OK', 'CSRFERR', 'NEED_LOGIN'].includes(event.replyCode) && event.replyCode,
                    event.hasReplyFloor && '已返回楼层'
                  ]
                : [
                    event.hasTip && '提示',
                    event.hasPostingForm && '表单',
                    event.hasTopicEntry && '主题链接',
                    event.hasMetaRefresh && '跳转'
                  ]
            )
              .filter(Boolean)
              .join(replyReceipt ? ' · ' : '、');
            add({
              time,
              site,
              stage: action + '回执',
              result: structure ? result + ' · ' + structure : result,
              failed: status !== 'posted' && status !== 'enqueued'
            });
          } else if (
            event.area === 'network' &&
            event.operation === 'test' &&
            event.phase === 'finish' &&
            ['success', 'blocked', 'failure'].includes(event.outcome)
          ) {
            const probe = httpStatus ? forumConnectivityResponse(event.source, httpStatus, event.reason) : undefined;
            const key = probeKey(event, 'source');
            if (key && probe && probe.outcome !== 'failure' && probe.outcome === event.outcome)
              classifiedProbes.add(key);
            const detail = event.outcome === 'success' ? '可访问' : (failures.get(event.reason) ?? '连接失败');
            add({
              time,
              site,
              stage: '站点连通性',
              result:
                probe && probe.outcome === event.outcome ? probe.message : [detail, http].filter(Boolean).join(' · '),
              failed: event.outcome === 'failure'
            });
            continue;
          }
          const accountStage =
            event.area === 'source' && event.phase === 'finish' && accountStages.get(event.operation);
          if (accountStage && ['success', 'failure', 'blocked', 'partial'].includes(event.outcome)) {
            const failed = event.outcome !== 'success';
            add({
              time,
              site,
              stage: accountStage,
              result: failed ? (failures.get(event.reason) ?? '读取失败') : '已读取',
              failed
            });
          } else if (
            event.source === 'linuxdo' &&
            event.area === 'credential' &&
            event.operation === 'check' &&
            event.phase === 'transport' &&
            event.isCurrent === true &&
            ['forum', 'alternate', 'alternate-login', 'challenge'].includes(event.verificationPage) &&
            ['load-end', 'http-error', 'load-error', 'load-timeout', 'renderer-gone'].includes(event.verificationAction)
          ) {
            if (event.verificationAction === 'load-end' && event.hasLoadError === true) continue;
            const failed = event.verificationAction !== 'load-end';
            const result =
              event.verificationAction === 'http-error' && httpStatus >= 400
                ? http
                : event.verificationAction === 'load-timeout'
                  ? '页面加载超时'
                  : failed
                    ? (failures.get(event.reason) ?? '页面加载失败')
                    : '页面已加载';
            add({ time, site, stage: '网站验证页', result, failed });
          }
        }
      } catch {
        incomplete = true;
      }
    }
  }
  collect(journal.jsLines, false);
  // The native writer may have committed a batch before acknowledging it.
  if (pending.size) {
    incomplete = true;
    collect([...pending].join('\n'), false);
  }
  collect(journal.nativeLines, true);
  for (const filter of ['all', 'failed', 'ech'] as const) {
    nativeEntries[filter].push(...jsEntries[filter]);
    keepNewest(nativeEntries[filter]);
  }
  return { ...nativeEntries, status: incomplete ? 'incomplete' : 'available' };
}

export async function readNetworkLog(): Promise<NetworkLogResult> {
  const buffered = bufferedDiagnosticLines();
  const journal = await readDiagnosticJournal(undefined, 'network');
  if (journal.status !== 'available') return { status: journal.status, all: [], failed: [], ech: [] };
  return networkLogEntries(journal, buffered);
}
