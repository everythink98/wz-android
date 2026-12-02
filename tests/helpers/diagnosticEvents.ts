import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

export function captureDiagnosticEvents() {
  const events: DiagnosticEvent[] = [];
  setDiagnosticWriter((event) => {
    events.push(event);
  });
  return events;
}
