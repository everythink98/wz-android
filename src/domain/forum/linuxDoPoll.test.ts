import { describe, expect, it } from 'vitest';
import { emptyLinuxDoPoll, parseLinuxDoPoll, serializeLinuxDoPoll } from './linuxDoPoll';

it('round-trips list markers and a multiword name while validating only the active poll fields', () => {
  const parsed = parseLinuxDoPoll('[poll name="summer poll"]\n#  标题\n \t- A\n+ B\n  保留内容\n[/poll]')!;
  expect(parsed).toMatchObject({ title: '标题', unknownBodyLines: ['  保留内容'] });
  expect(parsed.options).toEqual(['A', 'B']);
  const markdown = serializeLinuxDoPoll({ ...parsed, min: -1, max: -1, step: 0 });
  expect(parseLinuxDoPoll(markdown)).toMatchObject({ name: 'summer poll', options: ['A', 'B'] });
  expect(() => serializeLinuxDoPoll({ ...parsed, type: 'multiple', min: 3, max: 1 })).toThrow('最大值');
  expect(() => serializeLinuxDoPoll({ ...parsed, type: 'number', step: 0 })).toThrow('步长');
  expect(serializeLinuxDoPoll({ ...parsed, type: 'number', options: ['A', 'A'] })).not.toContain('* A');
});

describe('LinuxDo poll codec', () => {
  it('respects the account permission and server option limit', () => {
    const poll = emptyLinuxDoPoll();
    const capabilities = { groups: [], canUseStaffResults: false };
    expect(() => serializeLinuxDoPoll(poll, { ...capabilities, canCreate: false })).toThrow('不能创建投票');
    expect(() => serializeLinuxDoPoll(poll, { ...capabilities, maxOptions: 1 })).toThrow('最多允许 1');
    expect(serializeLinuxDoPoll(poll, { ...capabilities, maxOptions: 2 })).toContain('* 选项二');
  });
  it('covers official builder fields and preserves unknown attributes when edited', () => {
    const raw =
      '[poll name=poll2 type=multiple results=on_close min=1 max=2 public=true chartType=pie dynamic=true groups=staff,trust_level_3 close=2026-09-01T08:00:00.000Z future="keep me"]\n# 标题\n* A\n* B\n[/poll]';
    const poll = parseLinuxDoPoll(raw)!;
    expect(poll).toMatchObject({
      name: 'poll2',
      type: 'multiple',
      results: 'on_close',
      min: 1,
      max: 2,
      publicPoll: true,
      chartType: 'pie',
      dynamic: true,
      groups: ['staff', 'trust_level_3'],
      title: '标题',
      options: ['A', 'B'],
      unknownAttributes: ['future="keep me"']
    });
    const edited = serializeLinuxDoPoll({ ...poll, title: '新标题' });
    expect(edited).toContain('groups=staff,trust_level_3');
    expect(edited).toContain('future="keep me"');
  });

  it('serializes number and ranked-choice polls without inventing options', () => {
    const number = parseLinuxDoPoll('[poll type=number results=always min=1 max=10 step=2 public=false]\n[/poll]')!;
    expect(serializeLinuxDoPoll(number)).toContain('type=number results=always min=1 max=10 step=2 public=false');
    const ranked = parseLinuxDoPoll(
      '[poll type=ranked_choice results=on_vote public=true chartType=bar]\n* A\n* B\n[/poll]'
    )!;
    const rankedMarkdown = serializeLinuxDoPoll(ranked);
    expect(rankedMarkdown).toContain('type=ranked_choice');
    expect(rankedMarkdown).not.toContain('chartType=');
  });

  it('matches Discourse PollsValidator rules for multiple and number polls (#18)', () => {
    const base = emptyLinuxDoPoll();
    const capabilities = { groups: [], canUseStaffResults: false, maxOptions: 20 };
    expect(() => serializeLinuxDoPoll({ ...base, type: 'multiple', options: ['仅一项'], min: 1, max: 1 })).toThrow();
    expect(() => serializeLinuxDoPoll({ ...base, type: 'multiple', options: ['A', 'B'], min: 0, max: 2 })).toThrow();
    expect(() => serializeLinuxDoPoll({ ...base, type: 'multiple', options: ['A', 'B'], min: 2, max: 2 })).toThrow();
    expect(serializeLinuxDoPoll({ ...base, type: 'multiple', options: ['A', 'B'], min: 1, max: 2 })).toContain(
      'type=multiple results=always min=1 max=2'
    );

    expect(() => serializeLinuxDoPoll({ ...base, type: 'number', min: 1, max: 1, step: 1 }, capabilities)).toThrow();
    expect(() => serializeLinuxDoPoll({ ...base, type: 'number', min: 1, max: 3, step: 2 }, capabilities)).toThrow();
    expect(() => serializeLinuxDoPoll({ ...base, type: 'number', min: 1, max: 21, step: 1 }, capabilities)).toThrow(
      '最多允许 20'
    );
    expect(() =>
      serializeLinuxDoPoll({ ...base, type: 'number', min: 0, max: 2_147_483_648, step: 1_000_000_000 })
    ).toThrow();
    expect(serializeLinuxDoPoll({ ...base, type: 'number', min: 1, max: 20, step: 1 }, capabilities)).toContain(
      'min=1 max=20 step=1'
    );
  });
});
