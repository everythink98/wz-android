export type ForumContentMediaAdmission = {
  rowKey?: string;
  admitted: boolean;
  attemptId: string;
  canRetry: boolean;
  failure: 'error' | 'timeout' | null;
  progress: (value: number) => void;
  retry: () => boolean;
  settle: (outcome: 'displayed' | 'error') => void;
};

export const UNMANAGED_MEDIA_ADMISSION: ForumContentMediaAdmission = {
  admitted: true,
  attemptId: 'unmanaged',
  canRetry: false,
  failure: null,
  progress: () => undefined,
  retry: () => false,
  settle: () => undefined
};
