import type { TopicPoll } from './models';

export function pollSelectionBaseline(poll: TopicPoll) {
  return JSON.stringify([
    poll.id,
    poll.postId,
    poll.name,
    poll.title,
    !!poll.closed,
    !!poll.voted,
    !!poll.multiple,
    poll.min,
    poll.max,
    poll.options.map((option) => [option.id, option.label, Boolean(option.selected)])
  ]);
}

export function pollTotalVotes(poll: TopicPoll) {
  if (!poll.options.length) return undefined;
  let total = 0;
  for (const option of poll.options) {
    if (option.count === undefined) return undefined;
    total += option.count;
  }
  return total;
}

export function pollParticipationLabel(poll: TopicPoll) {
  if (typeof poll.participantCount === 'number') {
    return `${poll.participantCount} 人参与`;
  }
  const total = pollTotalVotes(poll);
  return total === undefined ? undefined : `${total} 票`;
}

// Yaohuo result pages can omit the option IDs. Only a label unique on both
// pages can identify the same choice after that transition.
export function yaohuoChoice(poll: TopicPoll, ids: readonly string[]) {
  if (ids.length !== 1) return;
  const chosen = poll.options.find((option) => option.id === ids[0]);
  if (!chosen) return;
  const unique = poll.options.filter((option) => option.label === chosen.label).length === 1;
  return { id: chosen.id, label: unique ? chosen.label : null };
}
export function chosenYaohuoOption(topicId: string, poll: TopicPoll, choice: { id: string; label: string | null }) {
  const matches = poll.options.filter(
    (option) =>
      option.id === choice.id ||
      (option.id.startsWith('yaohuo-' + topicId + '-result-') && option.label === choice.label)
  );
  return matches.length === 1 ? matches[0] : undefined;
}
