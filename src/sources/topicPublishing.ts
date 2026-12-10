import type { Fetcher } from '@/platform/network/request';
import type {
  CreateTopicInput,
  TopicCreationContext,
  TopicCreationSource,
  TopicDraft,
  TopicEditContext,
  TopicEditableFields
} from '@/domain/forum/topicComposer';
import { createNodeSeekTopic, loadNodeSeekTopicCreationContext } from '@/sources/nodeseek/topicCreation';
import { editNodeSeekTopic } from '@/sources/nodeseek/topicEditing';
import { createLinuxDoTopic } from '@/sources/linuxdo/topicCreation';
import { editLinuxDoTopic } from '@/sources/linuxdo/topicEditing';
import { createYaohuoTopic, loadYaohuoTopicCreationContext } from '@/sources/yaohuo/topicCreation';
import { editYaohuoTopic } from '@/sources/yaohuo/topicEditing';

type PublishingAccess = { fetcher: Fetcher; userAgent: string; signal?: AbortSignal };

export function loadTopicCreationRules(
  source: TopicCreationSource,
  access: PublishingAccess,
  readLinuxDoRules: () => Promise<TopicCreationContext>
) {
  switch (source) {
    case 'nodeseek':
      return loadNodeSeekTopicCreationContext(access);
    case 'linuxdo':
      return readLinuxDoRules();
    case 'yaohuo':
      return loadYaohuoTopicCreationContext(access);
  }
}

export function publishTopic(options: PublishingAccess & { input: CreateTopicInput }) {
  switch (options.input.draft.source) {
    case 'nodeseek':
      return createNodeSeekTopic(options);
    case 'linuxdo':
      return createLinuxDoTopic(options);
    case 'yaohuo':
      return createYaohuoTopic(options);
  }
}

export function saveTopicEdit(
  options: PublishingAccess & {
    draft: TopicDraft;
    context: TopicEditContext;
    checkpoint: (confirmed: Partial<TopicEditableFields>) => Promise<void>;
  }
) {
  switch (options.draft.source) {
    case 'nodeseek':
      return editNodeSeekTopic(options);
    case 'linuxdo':
      return editLinuxDoTopic(options);
    case 'yaohuo':
      return editYaohuoTopic(options);
  }
}

export { searchLinuxDoTopicTags } from '@/sources/linuxdo/topicCreation';
