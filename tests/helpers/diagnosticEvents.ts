import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

// Timestamps and the generated session ID can coincidentally contain short names or numbers.
export function eventPayload({ appSessionId, time, ...payload }: DiagnosticEvent) {
  return payload;
}

export function captureDiagnosticEvents() {
  const events: DiagnosticEvent[] = [];
  setDiagnosticWriter((event) => {
    events.push(event);
  });
  return events;
}

export async function withCapturedDiagnosticEvents(run: () => Promise<void> | void) {
  const events = captureDiagnosticEvents();
  try {
    await run();
  } finally {
    setDiagnosticWriter(null);
  }
  return events;
}
