import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';

const boundary = vi.hoisted(() => ({ accesses: 0, read: vi.fn() }));
vi.mock('react-native', () => ({
  NativeModules: {
    get NetworkProxyModule() {
      boundary.accesses++;
      return { getDefaultWebViewUserAgent: boundary.read };
    }
  }
}));

beforeEach(() => {
  vi.resetModules();
  boundary.accesses = 0;
  boundary.read.mockReset().mockResolvedValue('  PRIVATE_DEVICE_USER_AGENT  ');
});

async function observe(onEvent?: (event: DiagnosticEvent) => void) {
  const { setDiagnosticWriter } = await import('@/platform/diagnostics/diagnostics');
  const { getDefaultAndroidWebViewUserAgent: read } = await import('./androidWebViewUserAgent.android');
  const events: DiagnosticEvent[] = [];
  setDiagnosticWriter((event) => {
    events.push(event);
    onEvent?.(event);
  });
  onTestFinished(() => setDiagnosticWriter(null));
  return { events, read };
}

describe('on-demand Android WebView identity', () => {
  it('starts on demand and shares a single native read across concurrent, reentrant and cached requests', async () => {
    let nested: Promise<string> | undefined;
    const { read, events } = await observe((event) => {
      if (event.phase === 'finish' && event.outcome === 'success' && events.length === 2) nested = read();
    });
    expect(boundary.accesses).toBe(0);
    expect(boundary.read).not.toHaveBeenCalled();
    await expect(Promise.all([read(), read()])).resolves.toEqual(['PRIVATE_DEVICE_USER_AGENT', 'PRIVATE_DEVICE_USER_AGENT']);
    await expect(nested).resolves.toBe('PRIVATE_DEVICE_USER_AGENT');
    await expect(read()).resolves.toBe('PRIVATE_DEVICE_USER_AGENT');
    expect(boundary.read).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      expect.objectContaining({ area: 'webview', operation: 'read-user-agent', phase: 'intent', state: 'start' }),
      expect.objectContaining({
        operation: 'read-user-agent',
        phase: 'finish',
        outcome: 'success',
        state: 'ready',
        userAgentHash: expect.stringMatching(/^[0-9a-f]{8}$/)
      })
    ]);
    expect(events[1].traceId).toBe(events[0].traceId);
    expect(JSON.stringify(events)).not.toContain('PRIVATE_DEVICE');
  });

  it('rejects empty and malformed identities without poisoning a subsequent read', async () => {
    const { read } = await observe();
    boundary.read.mockResolvedValueOnce('   ').mockResolvedValueOnce({});
    await expect(read()).rejects.toThrow('默认浏览器身份读取失败');
    await expect(read()).rejects.toThrow('默认浏览器身份读取失败');
    await expect(read()).resolves.toBe('PRIVATE_DEVICE_USER_AGENT');
  });

  it('shares a failure with an intent listener and admits a fresh retry from the failure listener', async () => {
    const failure = new Error('PRIVATE_DEVICE_PROVIDER_ERROR');
    boundary.read.mockRejectedValueOnce(failure);
    let nested: Promise<string> | undefined;
    let retry: Promise<string> | undefined;
    const { read, events } = await observe((event) => {
      if (event.phase === 'intent' && events.length === 1) nested = read();
      if (event.outcome === 'failure' && events.length === 2) retry = read();
    });
    const outer = read();
    await expect(Promise.allSettled([outer, nested])).resolves.toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure }
    ]);
    await expect(retry).resolves.toBe('PRIVATE_DEVICE_USER_AGENT');
    await expect(read()).resolves.toBe('PRIVATE_DEVICE_USER_AGENT');
    expect(boundary.read).toHaveBeenCalledTimes(2);
    const finishes = events.filter((event) => event.phase === 'finish');
    expect(finishes).toEqual([
      expect.objectContaining({ outcome: 'failure', reason: 'identity_unavailable' }),
      expect.objectContaining({ outcome: 'success' })
    ]);
    expect(finishes[0].traceId).not.toBe(finishes[1].traceId);
    expect(JSON.stringify(events)).not.toContain('PRIVATE_DEVICE');
  });
});
