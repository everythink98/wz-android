import type { TopicPoll } from './models';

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
