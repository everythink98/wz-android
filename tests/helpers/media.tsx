import type { ReactNode } from 'react';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';

export const authenticatedMediaLanes = {
  nodeseek: 'authenticated',
  linuxdo: 'authenticated',
  yaohuo: 'authenticated'
} as const;

export function AuthenticatedMedia({ children }: { children: ReactNode }) {
  return (
    <ForumSessionEpochProvider readLanes={authenticatedMediaLanes} sessionEpochs={initialForumSessionEpochs}>
      {children}
    </ForumSessionEpochProvider>
  );
}
