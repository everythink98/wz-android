import type { ComposerSnapshot, ComposerSubmissionSettlement } from '@/domain/forum/structuredComposer';

export const acceptSubmission: ComposerSubmissionSettlement = async (complete) => complete();

export function nonEmptyRichSnapshot(revision: number, markdown: string): ComposerSnapshot {
  return {
    revision,
    markdown,
    mode: 'rich',
    isEmpty: false,
    validationIssues: [],
    pendingNodeSeekPolls: []
  };
}
