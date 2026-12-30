import { beforeEach, expect, it, vi } from 'vitest';
import type { TopicPoll } from '@/domain/forum/models';
import { rememberYaohuoChoice, restoreYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-secure-store', async () => (await import('../helpers/storageMocks')).memorySecureStore(store));
beforeEach(() => store.clear());
it('restores only a confirmed choice for the same account and topic across reordered result rows', async () => {
  const choices: TopicPoll = {
    options: [
      { id: '90', label: '甲' },
      { id: '71', label: '乙' }
    ]
  };
  const results: TopicPoll = {
    viewerId: '12',
    voted: true,
    options: [
      { id: 'yaohuo-42-result-1', label: '乙' },
      { id: 'yaohuo-42-result-2', label: '甲' }
    ]
  };
  await rememberYaohuoChoice('yaohuo:12', '42', choices, ['90']);
  expect((await restoreYaohuoChoice('42', results)).options.map((o) => !!o.selected)).toEqual([false, true]);
  for (const other of [
    { ...results, viewerId: '13' },
    { ...results, voted: false },
    { ...results, options: [...results.options, results.options[1]] }
  ]) {
    const restored = await restoreYaohuoChoice('42', other);
    expect(restored.options.some((option) => option.selected)).toBe(false);
  }
  const otherTopic = await restoreYaohuoChoice('43', results);
  expect(otherTopic.options.some((option) => option.selected)).toBe(false);
});

it('requires the original option ID when multiple choices shared a label at voting time', async () => {
  const options = [
    { id: '90', label: '甲' },
    { id: '71', label: '甲' }
  ];
  await rememberYaohuoChoice('yaohuo:12', '42', { options }, ['90']);

  const results = { viewerId: '12', voted: true, options: [{ id: 'yaohuo-42-result-1', label: '甲' }] };
  const synthetic = await restoreYaohuoChoice('42', results);
  expect(synthetic.options.map((option) => !!option.selected)).toEqual([false]);
  const identified = await restoreYaohuoChoice('42', { ...results, options: [...options].reverse() });
  expect(identified.options.filter((option) => option.selected).map((option) => option.id)).toEqual(['90']);
});
