import type { ScrollPositionSync } from '@shopify/flash-list';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';

export function reportScrollPositionSync(screen: 'library' | 'notifications' | 'topic', sample: ScrollPositionSync) {
  if (!sample.newCycle) return;
  const reason =
    sample.reason === 'anchor-reset'
      ? 'scroll_anchor_reset'
      : sample.reason === 'reattach'
        ? 'scroll_reattach'
        : undefined;
  if (!reason) return;
  const trace = beginDiagnosticTrace('navigation', 'scroll-correction', { screen });
  finishDiagnosticTrace(trace, 'success', {
    screen,
    reason,
    scrollCycleId: sample.cycleId,
    scrollRequestId: sample.requestId,
    previousOffset: sample.previousOffset,
    offset: sample.offset,
    correction: sample.correction
  });
}
