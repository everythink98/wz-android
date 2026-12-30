import { useEffect, useRef } from 'react';
import { Linking } from 'react-native';
import { parseTopicOpenLink } from '@/domain/forum/links';
import { diagnosticRef, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { isDiscourseAuthRedirectUrl } from '@/sources/discourseUserApiAuth';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { pushTopicRoute } from './appNavigation';

export type DiscourseAuthRedirectEvent = { id: number; origin: 'cold' | 'warm'; url: string };
type Destination = NonNullable<ReturnType<typeof parseTopicOpenLink>>;
type Callbacks = {
  onDiscourseAuthRedirect(event: DiscourseAuthRedirectEvent): void;
  onInitialUrlRead(hasAuthRedirect: boolean): void;
};

// 一个订阅内，认证和主题各自服从最后一次有效输入。导航可同步触发下一条链接。
export function useAppDeepLinkNavigation(
  linking: Pick<typeof Linking, 'getInitialURL' | 'addEventListener'> = Linking,
  pushTopic: typeof pushTopicRoute = pushTopicRoute,
  options: Callbacks
) {
  const sequence = useRef(0);
  const retry = useRef<(() => void) | null>(null);
  const push = useLatestCallback(pushTopic);
  const redirect = useLatestCallback(options.onDiscourseAuthRedirect);
  const settle = useLatestCallback(options.onInitialUrlRead);
  useEffect(() => {
    let authSeen = false;
    let topic: { destination: Destination; trace: DiagnosticTrace; status: 'waiting' | 'opening' | 'done' } | undefined;
    function deliver() {
      const current = topic;
      if (current?.status !== 'waiting') return;
      current.status = 'opening';
      try {
        const opened = push(current.destination);
        if (topic !== current) return;
        if (!opened) {
          current.status = 'waiting';
          return markDiagnosticStage(current.trace, 'guard', { state: 'queued', reason: 'not_ready' });
        }
        current.status = 'done';
        finishDiagnosticTrace(current.trace, 'success', { state: 'applied' });
      } catch {
        if (topic !== current) return;
        current.status = 'done';
        finishDiagnosticTrace(current.trace, 'failure', { reason: 'unknown' });
      }
    }
    retry.current = deliver;
    function receive(url: string | null, origin: 'warm' | 'cold', trace: DiagnosticTrace) {
      if (url && isDiscourseAuthRedirectUrl(url)) {
        if (origin === 'cold' && authSeen) return finishDiagnosticTrace(trace, 'stale', { reason: 'superseded' });
        authSeen = true;
        redirect({ id: ++sequence.current, origin, url });
        return finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', state: 'published' });
      }
      const destination = url && parseTopicOpenLink(url);
      if (!destination)
        return finishDiagnosticTrace(trace, url ? 'blocked' : 'noop', { reason: url ? 'unsupported' : 'not_ready' });
      if (origin === 'cold' && topic) return finishDiagnosticTrace(trace, 'stale', { reason: 'superseded' });
      if (topic && topic.status !== 'done') finishDiagnosticTrace(topic.trace, 'stale', { reason: 'superseded' });
      const { source, id } = destination.topic;
      markDiagnosticStage(trace, 'parse', {
        source,
        topicRef: diagnosticRef('topic', source + ':' + id),
        hasTargetReply: destination.location?.kind === 'reply'
      });
      topic = { destination, trace, status: 'waiting' };
      deliver();
    }
    const subscription = linking.addEventListener('url', ({ url }) => {
      if (retry.current === deliver)
        receive(url, 'warm', beginDiagnosticTrace('navigation', 'deep-link', { origin: 'warm' }));
    });
    const cold = beginDiagnosticTrace('navigation', 'deep-link', { origin: 'cold' });
    let reading = true;
    async function initial() {
      try {
        const url = await linking.getInitialURL();
        if (retry.current === deliver) receive(url ?? null, 'cold', cold);
      } catch {
        if (retry.current === deliver) finishDiagnosticTrace(cold, 'failure', { reason: 'unknown' });
      } finally {
        reading = false;
        if (retry.current === deliver) settle(authSeen);
      }
    }
    void initial();
    return () => {
      retry.current = null;
      subscription.remove();
      if (reading) finishDiagnosticTrace(cold, 'canceled', { reason: 'canceled' });
      if (topic && topic.status !== 'done') finishDiagnosticTrace(topic.trace, 'canceled', { reason: 'canceled' });
      topic = undefined;
    };
  }, [linking, push, redirect, settle]);
  return useLatestCallback(() => retry.current?.());
}
