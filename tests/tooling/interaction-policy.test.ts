import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps haptic feedback out of the app dependencies', () => {
  const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(dependencies).not.toHaveProperty('expo-haptics');
});
