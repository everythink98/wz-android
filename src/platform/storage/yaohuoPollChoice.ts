import type { TopicPoll } from '@/domain/forum/models';

function choiceKey(userId: string | undefined, topicId: string) {
  return userId && /^[1-9]\d*$/.test(userId) && /^[1-9]\d*$/.test(topicId)
    ? 'yaohuo.vote.' + userId + '.' + topicId
    : undefined;
}

export async function rememberYaohuoChoice(identityKey: string, topicId: string, poll: TopicPoll, ids: string[]) {
  const key = choiceKey(/^yaohuo:(\d+)$/.exec(identityKey)?.[1], topicId);
  if (!key || ids.length !== 1) return;
  const chosen = poll.options.find((option) => option.id === ids[0]);
  if (!chosen) return;
  const uniqueLabel = poll.options.filter((option) => option.label === chosen.label).length === 1;
  const { setItemAsync } = await import('expo-secure-store');
  await setItemAsync(key, JSON.stringify({ id: chosen.id, label: uniqueLabel ? chosen.label : null }));
}

export async function restoreYaohuoChoice(topicId: string, poll: TopicPoll): Promise<TopicPoll> {
  const key = choiceKey(poll.viewerId, topicId);
  if (!key || !poll.voted || poll.options.some((option) => option.selected)) return poll;
  try {
    const { getItemAsync } = await import('expo-secure-store');
    const raw = await getItemAsync(key);
    if (!raw) return poll;
    const choice = JSON.parse(raw);
    if (typeof choice?.id !== 'string') return poll;
    // Modern result rows omit vote IDs. Match a label only when it is unique on both pages.
    const matches = poll.options.filter(
      (option) =>
        option.id === choice.id ||
        (option.id.startsWith('yaohuo-' + topicId + '-result-') && option.label === choice.label)
    );
    if (matches.length !== 1) return poll;
    return {
      ...poll,
      options: poll.options.map((option) => (option === matches[0] ? { ...option, selected: true } : option))
    };
  } catch {
    return poll;
  }
}
