import type { QueryClient } from '@tanstack/react-query';
import { sha256Hex } from '@/domain/network/sha256';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { forumWriteReceiptKeys } from './serverState';

type Receipt = { phase: 'sending' | 'uncertain' };
type Outcome = 'confirmed' | 'uncertain' | 'failed';
type PayloadField = string | number | boolean | undefined | readonly PayloadField[];

export function prepareForumReplySubmission(
  client: QueryClient,
  source: SessionSite,
  scope: { identityKey: string; sessionEpoch: number; targetKey: string },
  content: string,
  options?: readonly PayloadField[]
) {
  const fingerprint = sha256Hex(JSON.stringify([content.trim(), options]));
  const key = forumWriteReceiptKeys.replySubmission(source, scope, fingerprint);
  const previous = client.getQueryData<Receipt>(key);
  return {
    phase: previous?.phase ?? ('ready' as const),
    begin(): ((outcome: Outcome) => void) | undefined {
      // A confirmation belongs only to the receipt the user saw before opening the dialog.
      if (previous?.phase === 'sending' || client.getQueryData(key) !== previous) return;
      const pending = client.setQueryData<Receipt>(key, { phase: 'sending' });
      return (outcome) => {
        if (client.getQueryData(key) !== pending) return;
        if (outcome === 'uncertain' || (outcome === 'failed' && previous?.phase === 'uncertain')) {
          client.setQueryData<Receipt>(key, { phase: 'uncertain' });
        } else {
          client.removeQueries({ queryKey: key, exact: true });
        }
      };
    }
  };
}
