import type { Fetcher } from '@/platform/network/request';
import type { TopicCreationContext, TopicCreationSource } from '@/domain/forum/topicComposer';
import { createLinuxDoTopic } from '@/sources/linuxdo/topicCreation';
import { editLinuxDoTopic } from '@/sources/linuxdo/topicEditing';
import { createNodeSeekTopic, loadNodeSeekTopicCreationContext } from '@/sources/nodeseek/topicCreation';
import { editNodeSeekTopic } from '@/sources/nodeseek/topicEditing';
import { createYaohuoTopic, loadYaohuoTopicCreationContext } from '@/sources/yaohuo/topicCreation';
import { editYaohuoTopic } from '@/sources/yaohuo/topicEditing';
export { searchLinuxDoTopicTags } from '@/sources/linuxdo/topicCreation';

const publishing = {
  linuxdo: { create: createLinuxDoTopic, edit: editLinuxDoTopic },
  nodeseek: { create: createNodeSeekTopic, edit: editNodeSeekTopic },
  yaohuo: { create: createYaohuoTopic, edit: editYaohuoTopic }
} satisfies Record<TopicCreationSource, { create: typeof createLinuxDoTopic; edit: typeof editLinuxDoTopic }>;

export function loadTopicCreationRules(
  source: TopicCreationSource,
  access: { fetcher: Fetcher; userAgent: string; signal?: AbortSignal },
  readLinuxDoRules: () => Promise<TopicCreationContext>
) {
  return {
    linuxdo: readLinuxDoRules,
    nodeseek: loadNodeSeekTopicCreationContext,
    yaohuo: loadYaohuoTopicCreationContext
  }[source](access);
}
export function publishTopic(options: Parameters<typeof createLinuxDoTopic>[0]) {
  return publishing[options.input.draft.source].create(options);
}
export function saveTopicEdit(options: Parameters<typeof editLinuxDoTopic>[0]) {
  return publishing[options.draft.source].edit(options);
}
