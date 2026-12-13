import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';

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
