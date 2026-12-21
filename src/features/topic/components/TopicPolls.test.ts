import { describe, expect, it } from 'vitest';
import { pollParticipationLabel } from '@/domain/forum/topicPollDisplay';

describe('TopicPolls', () => {
  const options = (a: number, b?: number) => [
    { id: 'a', label: 'A', count: a },
    { id: 'b', label: 'B', ...(b === undefined ? {} : { count: b }) }
  ];

  it.each([0, 2])('uses participant count %s before summed option votes', (participantCount) => {
    const poll = { participantCount, multiple: true, options: options(4, 3) };
    expect(pollParticipationLabel(poll)).toBe(`${participantCount} 人参与`);
  });

  it('falls back to summed votes when participant count is missing', () => {
    expect(pollParticipationLabel({ options: options(4, 3) })).toBe('7 票');
  });

  it('does not report a total from partially hidden counts', () => {
    expect(pollParticipationLabel({ options: options(1) })).toBeUndefined();
  });
});
