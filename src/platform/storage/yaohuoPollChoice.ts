import { yaohuoChoice, chosenYaohuoOption } from '@/domain/forum/topicPollDisplay';
import type { TopicPoll } from '@/domain/forum/models';

function choiceKey(userId: string | undefined, topicId: string) {
  return userId && /^[1-9]\d*$/.test(userId) && /^[1-9]\d*$/.test(topicId)
    ? 'yaohuo.vote.' + userId + '.' + topicId
    : undefined;
}

export async function rememberYaohuoChoice(identityKey: string, topicId: string, poll: TopicPoll, ids: string[]) {
  const key = choiceKey(/^yaohuo:(\d+)$/.exec(identityKey)?.[1], topicId);
  if (!key) return;
  const choice = yaohuoChoice(poll, ids);
  if (!choice) return;
  const { setItemAsync } = await import('expo-secure-store');
  await setItemAsync(key, JSON.stringify(choice));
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
    const selected = chosenYaohuoOption(topicId, poll, choice);
    if (!selected) return poll;
    return {
      ...poll,
      options: poll.options.map((option) => (option === selected ? { ...option, selected: true } : option))
    };
  } catch {
    return poll;
  }
}
