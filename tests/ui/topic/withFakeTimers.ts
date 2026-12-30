import { jest } from '@jest/globals';

export async function withFakeTimers(run: () => Promise<void>, systemTime?: number) {
  jest.useFakeTimers();
  try {
    if (systemTime !== undefined) jest.setSystemTime(systemTime);
    await run();
  } finally {
    jest.useRealTimers();
  }
}
