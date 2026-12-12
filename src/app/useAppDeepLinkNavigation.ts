import { useCallback, useEffect, useRef } from 'react';
import { Linking } from 'react-native';
import { parseForumTopicDestination, parseInternalTopicOpenLink } from '@/domain/forum/links';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { isDiscourseAuthRedirectUrl } from '@/platform/network/discourseUserApiAuth';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { pushTopicRoute } from './appNavigation';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';

export type DiscourseAuthRedirectEvent = {
  id: number;
  origin: 'cold' | 'warm';
  url: string;
};

type AppDeepLinkNavigationOptions = {
  onDiscourseAuthRedirect?: (event: DiscourseAuthRedirectEvent) => void;
  onInitialAuthDeepLinkSettled?: (hasAuthRedirect: boolean) => void;
};

type TopicOpen = {
  phase: 'queued' | 'dispatching';
  destination: RootStackParamList['Topic'];
  trace: DiagnosticTrace;
};

export function useAppDeepLinkNavigation(
  linking: Pick<typeof Linking, 'addEventListener' | 'getInitialURL'> = Linking,
  pushTopic: typeof pushTopicRoute = pushTopicRoute,
  options?: AppDeepLinkNavigationOptions
) {
  const authRedirectSequenceRef = useRef(0);
  const callbacks = useCommittedRef(options);
  const navigate = useLatestCallback(pushTopic);
  const ready = useRef<(() => void) | null>(null);
  useEffect(() => {
    // A warm redirect can supersede a cold redirect without dropping an unrelated topic, and vice versa.
    const seen = new Set<'auth' | 'topic'>();
    let pending: TopicOpen | null = null;
    const deliver = () => {
      const request = pending;
      if (request?.phase !== 'queued') return;
      request.phase = 'dispatching';
      try {
        const applied = navigate(request.destination);
        if (pending !== request) return;
        if (applied) {
          pending = null;
          finishDiagnosticTrace(request.trace, 'success', { state: 'applied' });
        } else {
          request.phase = 'queued';
          markDiagnosticStage(request.trace, 'guard', { state: 'queued', reason: 'not_ready' });
        }
      } catch (error) {
        if (pending === request) pending = null;
        finishDiagnosticTrace(request.trace, 'failure', { reason: 'unknown' });
        throw error;
      }
    };
    ready.current = deliver;
    const openUrl = (url: string | null | undefined, origin: 'cold' | 'warm', trace: DiagnosticTrace) => {
      if (url && isDiscourseAuthRedirectUrl(url)) {
        if (origin === 'cold' && seen.has('auth')) {
          finishDiagnosticTrace(trace, 'stale', { reason: 'superseded' });
          return;
        }
        seen.add('auth');
        callbacks.current?.onDiscourseAuthRedirect?.({
          id: ++authRedirectSequenceRef.current,
          origin,
          url: url.trim()
        });
        finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', state: 'applied' });
        return;
      }
      if (origin === 'cold' && seen.has('topic')) {
        finishDiagnosticTrace(trace, 'stale', { reason: 'superseded' });
        return;
      }
      const destination = url ? parseInternalTopicOpenLink(url) || parseForumTopicDestination(url) : null;
      if (!destination) {
        finishDiagnosticTrace(trace, url ? 'blocked' : 'noop', { reason: url ? 'unsupported' : 'not_ready' });
        return;
      }
      seen.add('topic');
      if (pending) finishDiagnosticTrace(pending.trace, 'stale', { reason: 'superseded' });
      pending = { phase: 'queued', destination, trace };
      markDiagnosticStage(trace, 'parse', {
        source: destination.topic.source,
        topicRef: diagnosticRef('topic', `${destination.topic.source}:${destination.topic.id}`),
        hasTargetReply: destination.location?.kind === 'reply'
      });
      deliver();
    };
    const subscription = linking.addEventListener('url', ({ url }) => {
      if (ready.current === deliver)
        openUrl(url, 'warm', beginDiagnosticTrace('navigation', 'deep-link', { origin: 'warm' }));
    });
    const trace = beginDiagnosticTrace('navigation', 'deep-link', { origin: 'cold' });
    const readInitial = async () => {
      try {
        const url = await linking.getInitialURL();
        if (ready.current === deliver) openUrl(url, 'cold', trace);
      } catch {
        finishDiagnosticTrace(trace, 'failure', { reason: 'unknown' });
      } finally {
        if (ready.current === deliver) callbacks.current?.onInitialAuthDeepLinkSettled?.(seen.has('auth'));
      }
    };
    void readInitial();
    return () => {
      ready.current = null;
      subscription.remove();
      finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
      if (pending) finishDiagnosticTrace(pending.trace, 'canceled', { reason: 'canceled' });
      pending = null;
    };
  }, [callbacks, linking, navigate]);

  return useCallback(() => ready.current?.(), []);
}
