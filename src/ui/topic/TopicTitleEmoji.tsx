import { createContext, memo, useContext, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { useEmojiCatalog, type EmojiCatalog as EmojiQuery } from '@/platform/query/emojiCatalog';
import { linuxDoEmojiParts, LinuxDoTitleParts } from '@/ui/text/LinuxDoEmoji';

export const TopicTitleEmojiQueryContext = createContext<EmojiQuery | null>(null);

type TitleProps = { text: string; fontSize: number; renderText?: (text: string) => ReactNode };

const TitleText = memo(function TitleText({ text, urls, ...props }: TitleProps & { urls?: DiscourseEmojiUrlMap }) {
  return <LinuxDoTitleParts parts={linuxDoEmojiParts(text, urls)} {...props} />;
});

function TitleWithCatalog({ query, ...props }: TitleProps & { query: EmojiQuery }) {
  const { data } = useEmojiCatalog(query);
  return <TitleText {...props} urls={data} />;
}

function TitleWithCachedCatalog({ query, ...props }: TitleProps & { query: EmojiQuery }) {
  const client = useQueryClient();
  return <TitleText {...props} urls={client.getQueryData<DiscourseEmojiUrlMap>(query.queryKey)} />;
}

export function TopicTitleEmoji({ localOnly, ...props }: TitleProps & { localOnly?: boolean }) {
  const query = useContext(TopicTitleEmojiQueryContext);
  const Title = localOnly ? TitleWithCachedCatalog : TitleWithCatalog;
  return query ? <Title {...props} query={query} /> : <TitleText {...props} />;
}
