import { expect, it, vi } from 'vitest';
import { readDiagnosticJournal } from './nativeDiagnosticJournal';
import { readNetworkLog } from './networkLog';

vi.mock('./nativeDiagnosticJournal', () => ({ readDiagnosticJournal: vi.fn() }));
vi.mock('./diagnosticFileStore', () => ({ bufferedDiagnosticLines: () => '' }));

it('separates a pooled TLS read, a handshake and local versus upstream 502 (MORE-01)', async () => {
  const base = { source: 'linuxdo', diagnosticKind: 'network', operation: 'request', outcome: 'failure' };
  const call = { phase: 'call-failed', errorType: 'SSLHandshakeException' };
  const post = { phase: 'verification-failed', resource: 'cdk-post' };
  const records = [
    { ...call, transportError: 'TLS_READ' },
    { ...call, transportError: 'TLS_HANDSHAKE' },
    { ...call, transportError: 'private.example' },
    { ...post, verificationFailure: 'transport', localGateway502: true, socketFailure: 'timeout', elapsedMs: 2100 },
    { ...post, verificationFailure: 'http', status: 502 },
    { phase: 'call-failed', transportError: 'CONNECT_FAILED', elapsedMs: 4015, socketFailure: 'other' },
    { phase: 'call-failed', transportError: 'CONNECT_FAILED', elapsedMs: 'private.example' },
    { phase: 'call-failed', transportError: 'CONNECT_FAILED', elapsedMs: 4015, outcome: 'canceled' }
  ];
  vi.mocked(readDiagnosticJournal).mockResolvedValue({
    status: 'available',
    health: {},
    crashLines: '',
    nativeLines: records.map((e, i) => JSON.stringify({ ...base, ...e, timeMs: records.length - i })).join('\n'),
    jsLines: ''
  });
  const { failed } = await readNetworkLog();
  expect(failed.slice(0, 3).map((e) => e.stage)).toEqual(['TLS 读取', 'TLS 握手', 'TLS 连接']);
  expect(failed[3].result).toContain('本地 502');
  expect(failed[3].result).toContain('2100 ms');
  expect(failed[4].result).toBe('网站响应错误 · HTTP 502');
  expect(failed.slice(5).map((e) => e.result)).toEqual(['未能建立 TCP 连接 · 4015 ms', '失败']);
  expect(JSON.stringify(failed)).not.toContain('private.example');
});

it('separates ECH acceptance from plain HTTPS and keeps historical handshakes readable (MORE-01)', async () => {
  const base = { source: 'linuxdo', diagnosticKind: 'network', operation: 'request', phase: 'ech-end' };
  const records = [
    { outcome: 'success', echStatus: 'accepted' },
    { outcome: 'success', echStatus: 'updated' },
    { outcome: 'noop', echStatus: 'plain' },
    { outcome: 'noop', echStatus: 'fallback' },
    { outcome: 'noop', echStatus: 'unsupported' },
    { outcome: 'noop', echStatus: 'config_timeout' },
    { outcome: 'success' },
    { outcome: 'noop' },
    { outcome: 'success', echStatus: 'fallback' },
    { outcome: 'noop', echStatus: 'accepted' },
    { outcome: 'success', echStatus: 'private.invalid' }
  ];
  vi.mocked(readDiagnosticJournal).mockResolvedValue({
    status: 'available',
    health: {},
    crashLines: '',
    nativeLines: records.map((e, i) => JSON.stringify({ ...base, ...e, timeMs: records.length - i })).join('\n'),
    jsLines: ''
  });
  const { ech, failed } = await readNetworkLog();
  expect(ech.map((entry) => entry.result)).toEqual([
    '握手域名已加密',
    '已更新 ECH 配置，握手域名已加密',
    '无 ECH 配置，使用普通 HTTPS',
    '服务器已确认停用 ECH，使用普通 HTTPS',
    '不支持该 ECH 配置，使用普通 HTTPS',
    '获取 ECH 配置超时，使用普通 HTTPS',
    '握手域名已加密',
    '无 ECH 配置，使用普通 HTTPS'
  ]);
  expect(ech.filter((entry) => entry.ech === 'encrypted').map((entry) => entry.time)).toEqual([11, 10, 5]);
  expect(failed).toEqual([]);
});

it('keeps the newest 80 per filter, preserving ties across both journals (MORE-01)', async () => {
  const native = { source: 'linuxdo', diagnosticKind: 'network', operation: 'request' };
  const http = { ...native, phase: 'response-headers' };
  const events = Array.from({ length: 500 }, (_, index) => {
    const offset = (index * 193) % 500;
    return [
      { ...http, status: 503, timeMs: offset + 1 },
      { ...native, phase: 'ech-end', outcome: 'success', timeMs: offset + 501 },
      { ...http, status: 200, timeMs: offset + 1001 }
    ];
  }).flat();
  const identity = {
    source: 'nodeseek',
    area: 'session',
    operation: 'refresh',
    phase: 'finish',
    outcome: 'failure',
    time: new Date(1500).toISOString()
  };
  vi.mocked(readDiagnosticJournal).mockResolvedValue({
    status: 'available',
    health: {},
    crashLines: '',
    nativeLines: events.map((event) => JSON.stringify(event)).join('\n') + '\n{incomplete',
    jsLines: '\n' + JSON.stringify(identity)
  });
  const { all, failed, ech, status } = await readNetworkLog();
  expect(status).toBe('incomplete');
  const newest = (end: number, count: number) => Array.from({ length: count }, (_, i) => end - i);
  expect(all.map((entry) => entry.time)).toEqual([1500, ...newest(1500, 79)]);
  expect(all.slice(0, 2).map((entry) => entry.site)).toEqual(['linux.do', 'NodeSeek']);
  expect(failed.map((entry) => entry.time)).toEqual([1500, ...newest(500, 79)]);
  expect(ech.map((entry) => entry.time)).toEqual(newest(1000, 80));
});
