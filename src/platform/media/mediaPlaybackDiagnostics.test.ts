import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { afterEach, assert, describe, expect, it } from 'vitest';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { linkDiagnosticRefs } from '@/platform/diagnostics/diagnosticPolicy';
import { playerLoadDiagnosticAttempt, recordMediaBudgetTimeout } from './mediaPlaybackDiagnostics';

afterEach(() => setDiagnosticWriter(null));

describe('native media diagnostic lifecycle', () => {
  it('preserves a playback failure after readiness and correlates its budget without media contents', () => {
    const events = captureDiagnosticEvents();
    const uri = 'https://private.invalid/media?token=SECRET';
    const identity = `audio:private-session:${uri}`;
    linkDiagnosticRefs('media', [uri, identity]);
    const attempt = playerLoadDiagnosticAttempt(uri, 'audio', 7);
    attempt.stage('player-replace');
    attempt.ready();
    attempt.failed(new Error('codec failed SECRET'));
    attempt.failed(new Error('duplicate SECRET'));
    recordMediaBudgetTimeout(identity, 'audio', 30_000);
    const load = events.find((event) => event.operation === 'player-load' && event.phase === 'intent');
    assert.exists(load, 'Expected a player-load intent');
    expect(events.find((event) => event.operation === 'player-error')).toMatchObject({ parentTraceId: load.traceId });
    expect(events.filter((event) => event.phase === 'finish')).toEqual([
      expect.objectContaining({ operation: 'player-load', outcome: 'success' }),
      expect.objectContaining({ operation: 'player-error', outcome: 'failure', mediaFailure: 'decode_error' }),
      expect.objectContaining({ operation: 'media-budget', reason: 'timeout' })
    ]);
    expect(load.mediaRef).toMatch(/^media-\d+$/);
    expect(new Set(events.map((event) => event.mediaRef)).size).toBe(1);
    expect(JSON.stringify(events)).not.toMatch(/SECRET|private/);
  });

  it('ignores native callbacks after the owning attempt is canceled', () => {
    const recordedEvents = captureDiagnosticEvents();
    const attempt = playerLoadDiagnosticAttempt('https://example.invalid/canceled', 'video', 1);
    attempt.canceled();
    attempt.ready();
    attempt.failed(new Error('late failure'));
    expect(recordedEvents.filter((event) => event.phase === 'finish')).toEqual([
      expect.objectContaining({ operation: 'player-load', outcome: 'canceled' })
    ]);
  });

  it.each([
    ['ready', 'success'],
    ['failed', 'failure']
  ] as const)('ignores late player errors after %s and release', (event, outcome) => {
    const recordedEvents = captureDiagnosticEvents();
    const attempt = playerLoadDiagnosticAttempt('https://example.invalid/released', 'video', 2);
    attempt[event]();
    attempt[event]();
    attempt.canceled();
    attempt.ready();
    attempt.failed(new Error('late failure'));
    expect(recordedEvents.filter((entry) => entry.phase === 'finish')).toEqual([
      expect.objectContaining({ operation: 'player-load', outcome })
    ]);
  });
});
