import { useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import { type NativeScrollEvent, type NativeSyntheticEvent, View } from 'react-native';
import type { FlashListRef } from '@shopify/flash-list';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createStardustPayments } from '@/features/topic/actions/stardustPayments';
import type { ReplyOrder, TopicDetail, TopicLocationTarget } from '@/domain/forum/models';
import type { ReadGateway } from '@/sources/readGateway';
import { TopicContentList } from '@/features/topic/components/TopicContentList';
import type { TopicListItem } from '@/features/topic/model/topicListModel';
import { useTopicController } from '@/features/topic/useTopicController';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import { useHtmlRenderingController } from '@/features/topic/rendering/useHtmlRenderingController';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { inactiveTopicActions } from '../topicInteractionFixture';

type Controller = ReturnType<typeof useTopicController>;
export type ReadingObservation = {
  read: Controller;
  session: ReturnType<typeof useTopicSessionController>;
  command: number | ReplyOrder;
  locate: (location: TopicLocationTarget, id: number) => void;
};
const noop = () => undefined;
const unexpected = async () => {
  throw new Error('Unexpected write or transport in reading fixture');
};
const actions = inactiveTopicActions(createStardustPayments(), () => ({ allowed: false, reason: 'unsupported' }));

export function ReadingProbe({
  observe,
  onPositioned,
  onNativeScroll,
  detail,
  gateway,
  list
}: {
  observe?: (value: ReadingObservation) => void;
  onPositioned?: (command: ReadingObservation['command']) => void;
  onNativeScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  detail: TopicDetail;
  gateway: ReadGateway;
  list: RefObject<FlashListRef<TopicListItem> | null>;
}) {
  const [command, setCommand] = useState<{ location?: TopicLocationTarget; id: number }>({ id: 1 });
  const reader = useMemo(() => createEmptyReaderData(), []);
  const session = useTopicSessionController({ notify: noop, topic: detail });
  const read = useTopicController({
    isSoleTopicRoute: () => true,
    onReplyLocationResolved: () => undefined,
    onRetryIdentityStatus: () => undefined,
    focused: true,
    appActive: true,
    commitReaderData: noop,
    notify: noop,
    onOpenTopic: noop,
    readerData: reader,
    requestReadVerification: unexpected,
    showYaohuoLogin: unexpected,
    readGateway: gateway,
    location: command.location,
    locationRequestId: command.id,
    topicSession: session
  });
  const { settings, theme } = useReaderThemeStyles(() => ({}));
  const html = useHtmlRenderingController({
    mediaSessionIdentity: `reading-proof:${detail.id}`,
    selectedTopic: detail,
    topicDetail: read.topicDetail,
    settings,
    theme,
    webViewBlockMessage: '',
    onOpenExternalUrl: noop,
    onOpenImagePreview: noop,
    onOpenTopic: noop,
    onOpenUser: noop
  });
  const request = read.readingEntry.command?.kind === 'order' ? session.state.replyOrder : command.id;
  useLayoutEffect(() => {
    observe?.({ read, session, command: request, locate: (location, id) => setCommand({ location, id }) });
  });
  const observed: Controller = {
    ...read,
    readingEntry: {
      ...read.readingEntry,
      onViewportConfirmed() {
        onPositioned?.(request);
        read.readingEntry.onViewportConfirmed();
      }
    }
  };
  return (
    <View style={{ flex: 1 }}>
      <TopicContentList
        actions={actions}
        article={{ busy: read.topicBusy, error: read.topicError, topic: read.topicDetail }}
        commentSearchFocused={false}
        discourseEmojiUrls={{}}
        headerError={null}
        html={{ ...html, contentWidth: 340, mediaSessionIdentity: `reading-proof:${detail.id}` }}
        nodeSeekUserId={null}
        onImagePreviewDescriptors={noop}
        onCommentSearchFocusChange={noop}
        onOpenTopic={noop}
        onOpenUser={noop}
        onScrollProgress={onNativeScroll ?? noop}
        read={observed}
        session={session}
        topicScrollRef={list}
      />
    </View>
  );
}
