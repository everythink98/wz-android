import { describe, expect, it } from 'vitest';
import { createNotificationOpenIntent } from './notificationOpenIntent';

type Operation = 'deliver' | 'emit';

// The native emitter writes a single last response before enqueuing each FIFO listener event.
function* deliveries(emissionsLeft: number, queued: number): Generator<Operation[]> {
  if (emissionsLeft === 0 && queued === 0) {
    yield [];
    return;
  }
  if (queued > 0) {
    for (const rest of deliveries(emissionsLeft, queued - 1)) yield ['deliver', ...rest];
  }
  if (emissionsLeft > 0) {
    for (const rest of deliveries(emissionsLeft - 1, queued + 1)) yield ['emit', ...rest];
  }
}

describe('cold notification response ordering', () => {
  it('admits the latest opening once and drops superseded native events across every bounded FIFO schedule', () => {
    let schedulesChecked = 0;
    for (const olderEvents of [0, 1, 2]) {
      for (const snapshotEcho of [false, true]) {
        for (const newEvents of [0, 1, 2, 3]) {
          for (const schedule of deliveries(newEvents, olderEvents + Number(snapshotEcho))) {
            for (const navigationReady of [false, true]) {
              const owner = createNotificationOpenIntent();
              const events = Array.from({ length: olderEvents }, (_, index) => `old-${index}`);
              if (snapshotEcho) events.push('snapshot');
              const opened: string[] = [];
              let latestNativeKey: string | null = 'snapshot';
              let emitted = 0;

              function accept(key: string) {
                const trace = {
                  area: 'app',
                  operation: 'notification-response',
                  appSessionId: 'app',
                  traceId: key,
                  startedAt: 0
                } as const;
                const request = { source: 'linuxdo', trace } as const;
                if (owner.receive(key, request).kind === 'duplicate') return;
                opened.push(key);
                if (navigationReady) owner.opened(request);
                else owner.waiting(request);
                latestNativeKey = null;
              }

              owner.observedSnapshot('snapshot');
              accept('snapshot');
              for (const operation of schedule) {
                if (operation === 'emit') {
                  latestNativeKey = `new-${emitted++}`;
                  events.push(latestNativeKey);
                } else {
                  const key = events.shift()!;
                  if (owner.acceptsEvent(key, () => latestNativeKey)) accept(key);
                }
              }
              const last = newEvents ? `new-${newEvents - 1}` : 'snapshot';
              const witness = JSON.stringify({ olderEvents, snapshotEcho, newEvents, schedule, navigationReady });
              expect(opened.at(-1), witness).toBe(last);
              expect(
                opened.some((key) => key.startsWith('old-')),
                witness
              ).toBe(false);
              expect(new Set(opened).size, witness).toBe(opened.length);
              expect(owner.dispatchPending()?.trace.traceId, witness).toBe(navigationReady ? undefined : last);
              schedulesChecked++;
            }
          }
        }
      }
    }
    expect(schedulesChecked).toBe(404);
  });
});
