import { expect, it, vi } from 'vitest';
import cases from '../fixtures/native-network-diagnostics.json';
import { normalizeNativeReadNetworkDiagnosticEvents } from '@/platform/diagnostics/nativeReadNetworkDiagnostics';

vi.mock('react-native', () => ({ NativeModules: {} }));

it.each(cases)('exports only permitted network fields for $name', ({ input, native, exported }) => {
  for (const fields of [input, native]) {
    const result = normalizeNativeReadNetworkDiagnosticEvents([
      { timeMs: 0, operation: 'request', phase: 'connection-acquired', ...fields }
    ]);
    expect(result).toEqual([
      {
        type: 'native-read-network',
        schemaVersion: 1,
        time: '1970-01-01T00:00:00.000Z',
        appSessionId: 'native-read-runtime',
        traceId: 'native-request-0-0',
        area: 'network',
        operation: 'request',
        phase: 'transport',
        nativePhase: 'connection-acquired',
        outcome: 'success',
        durationMs: 0,
        ...exported
      }
    ]);
  }
});
