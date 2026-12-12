import { expect, it } from 'vitest';
import { safeCssColor } from './safeCssColor';

it.each([
  [' ReBeccaPurple\t!ImPoRtAnT\n', 'ReBeccaPurple'],
  ['#Fab!important', '#Fab'],
  [' rgba(12, 34, 56, .5) ', 'rgba(12, 34, 56, .5)'],
  [' HSL(30deg, 20%, 80%)\u00a0!IMPORTANT', 'HSL(30deg, 20%, 80%)'],
  ['red ! important', ''],
  ['red !important !important', ''],
  ['red !İmportant', ''],
  ['red !important; background: url(a)', ''],
  ['url(a) !important', '']
])('preserves safe color spelling and rejects invalid priority suffixes in %j', (value, expected) => {
  expect(safeCssColor(value)).toBe(expected);
});
