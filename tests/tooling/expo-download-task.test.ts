// @vitest-environment node
import { DownloadTask as packagedTask } from 'expo-file-system';
import { describe, expect, it, vi } from 'vitest';
import { DownloadTask as sourceTask } from '../../node_modules/expo-file-system/src/NetworkTasks';

const native = vi.hoisted(() => ({
  appendedRange: false,
  resume: vi.fn<() => Promise<string>>()
}));

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-modules-core', () => ({
  requireNativeModule(name: string) {
    if (name !== 'FileSystem') throw new Error(`Unexpected Expo native module ${name}`);
    return {
      FileSystemDirectory: class {},
      FileSystemFile: class {
        constructor(readonly uri: string) {}
        validatePath() {}
      },
      FileSystemDownloadTask: class {
        get appendedRange() {
          return native.appendedRange;
        }
        resume() {
          return native.resume();
        }
      }
    };
  }
}));

describe.each([
  { entry: 'default', DownloadTask: packagedTask },
  { entry: 'expo-source', DownloadTask: sourceTask }
])('Expo DownloadTask ($entry)', ({ DownloadTask }) => {
  it.each([true, false])('exposes the native range append result %s only after completion', async (appended) => {
    const fileUri = 'file:///cache/update.apk';
    const task = DownloadTask.fromSavable({
      url: 'https://example.test/update.apk',
      fileUri,
      isDirectory: false,
      resumeData: '89'
    });
    const completion = Promise.withResolvers<string>();
    native.resume.mockReturnValueOnce(completion.promise);
    native.appendedRange = appended;
    expect(task.appendedRange).toBe(false);
    const resumed = task.resumeAsync();
    expect(task.appendedRange).toBe(false);
    completion.resolve(fileUri);
    expect((await resumed)?.uri).toBe(fileUri);
    expect(task.appendedRange).toBe(appended);
  });
});
