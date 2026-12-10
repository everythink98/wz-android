import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type QuoteContent = { instanceKey: string; contentToken: string };
type QuoteLayout = { topicKey: string; visit: number; tokens: ReadonlyMap<string, string> };
const emptyTokens: ReadonlyMap<string, string> = new Map();

export function useTopicQuoteLayout(topicKey: string) {
  const [layout, setLayout] = useState<QuoteLayout>({ topicKey, visit: 0, tokens: emptyTokens });
  if (layout.topicKey !== topicKey) setLayout({ topicKey, visit: layout.visit + 1, tokens: emptyTokens });
  const { visit } = layout;
  const committed = useCommittedRef(layout);
  const frames = useRef(new Map<string, { contentToken: string; frame?: number }>());
  useLayoutEffect(() => {
    const pending = frames.current;
    return () => {
      for (const { frame } of pending.values()) if (frame !== undefined) cancelAnimationFrame(frame);
      pending.clear();
    };
  }, [visit]);

  const markLayout = useCallback(
    ({ instanceKey, contentToken }: QuoteContent) => {
      if (!topicKey || committed.current.visit !== visit) return;
      const pending = frames.current;
      const previous = pending.get(instanceKey);
      if (previous?.contentToken === contentToken) return;
      if (previous) {
        if (previous.frame !== undefined) cancelAnimationFrame(previous.frame);
        pending.delete(instanceKey);
      }
      if (committed.current.tokens.get(instanceKey) === contentToken) return;
      const next: { contentToken: string; frame?: number } = { contentToken };
      pending.set(instanceKey, next);
      next.frame = requestAnimationFrame(() => {
        if (pending.get(instanceKey) !== next) return;
        pending.delete(instanceKey);
        setLayout((current) => {
          if (current.visit !== visit || current.tokens.get(instanceKey) === contentToken) return current;
          const tokens = new Map(current.tokens);
          tokens.set(instanceKey, contentToken);
          return { ...current, tokens };
        });
      });
    },
    [committed, topicKey, visit]
  );
  return { tokens: layout.tokens, markLayout };
}
