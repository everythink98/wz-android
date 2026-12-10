import { expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { readComposerMode, readRecentYaohuoEmoji, rememberYaohuoEmoji, saveComposerMode } from './composerPreferences';

vi.mock('@react-native-async-storage/async-storage', () => {
  const values = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => values.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        values.set(key, value);
      })
    }
  };
});

const emoji = (name: string) => ({ label: name, urls: [`https://img.example/${name}.png`] });

it('preserves legacy preferences and retains each accepted emoji in input order across concurrent editors', async () => {
  const key = 'wz:composer:yaohuo-recent-emoji';
  const legacy = Array.from({ length: 24 }, (_, i) => emoji(String(i)));
  await AsyncStorage.setItem(key, JSON.stringify(legacy));
  await AsyncStorage.setItem('wz:composer:mode:yaohuo', 'source');
  const first = rememberYaohuoEmoji(emoji('first'), () => true);
  const second = rememberYaohuoEmoji(emoji('second'), () => true);
  const duplicate = rememberYaohuoEmoji(legacy[0]!, () => true);
  await saveComposerMode('linuxdo', 'rich');
  await expect(readRecentYaohuoEmoji()).resolves.toEqual([
    legacy[0],
    emoji('second'),
    emoji('first'),
    ...legacy.slice(1, 22)
  ]);
  await Promise.all([first, second, duplicate]);
  await expect(readComposerMode('yaohuo')).resolves.toBe('source');
});

it('rejects a retired editor’s write after storage returns and allows the next editor to save', async () => {
  const read = Promise.withResolvers<string | null>();
  let current = true;
  vi.mocked(AsyncStorage.getItem).mockReturnValueOnce(read.promise);
  const first = rememberYaohuoEmoji(emoji('retired'), () => current);
  await Promise.resolve();
  current = false;
  const next = rememberYaohuoEmoji(emoji('new-owner'), () => true);
  read.resolve('[]');
  await Promise.all([first, next]);
  const saved = await readRecentYaohuoEmoji();
  expect(saved[0]).toEqual(emoji('new-owner'));
  expect(saved).not.toContainEqual(emoji('retired'));
});
