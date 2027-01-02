import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { focusManager } from '@tanstack/react-query';
import * as DocumentPicker from 'expo-document-picker';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { withPickedAttachmentCopies } from './pickedAttachmentCopies';
import { RequestCanceledError } from '@/platform/network/request';
import { expectNoCalls } from '../../../tests/unit/checks';

const fsMock = vi.hoisted(() => ({
  files: new Set<string>(),
  delete: vi.fn<(uri: string) => void>()
}));

vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-file-system', async () => {
  const { joinVirtualFileUri } = await import('../../../tests/helpers/expoFileSystemMock');
  return {
    Paths: { cache: 'file:///cache' },
    Directory: class {
      readonly uri: string;
      constructor(...parts: (string | { uri: string })[]) {
        this.uri = `${joinVirtualFileUri(parts)}/`;
      }
    },
    File: class {
      constructor(readonly uri: string) {}
      get exists() {
        return fsMock.files.has(this.uri);
      }
      delete() {
        fsMock.delete(this.uri);
        fsMock.files.delete(this.uri);
      }
    }
  };
});

const copiedAsset: DocumentPicker.DocumentPickerAsset = {
  uri: 'file:///cache/DocumentPicker/12345678-1234-1234-1234-123456789abc.jpg',
  name: 'photo.jpg',
  mimeType: 'image/jpeg',
  size: 512,
  lastModified: 1_700_000_000_000
};
const outOfScopeAsset: DocumentPicker.DocumentPickerAsset = {
  uri: 'file:///storage/emulated/0/DCIM/original.jpg',
  name: 'original.jpg',
  mimeType: 'image/jpeg',
  size: 512,
  lastModified: 1_700_000_000_000
};
const nonUuidCacheAsset: DocumentPicker.DocumentPickerAsset = {
  uri: 'file:///cache/DocumentPicker/keep-manual.jpg',
  name: 'keep-manual.jpg',
  mimeType: 'image/jpeg',
  size: 256,
  lastModified: 1_700_000_000_000
};

function spyOnFocusUnsubscribe() {
  const unsubscribeSpies: ReturnType<typeof vi.fn>[] = [];
  const originalSubscribe = focusManager.subscribe.bind(focusManager);
  vi.spyOn(focusManager, 'subscribe').mockImplementation((listener) => {
    const realUnsubscribe = originalSubscribe(listener);
    const wrapped = vi.fn(() => realUnsubscribe());
    unsubscribeSpies.push(wrapped);
    return wrapped;
  });
  return unsubscribeSpies;
}

describe('withPickedAttachmentCopies', () => {
  beforeEach(() => {
    fsMock.files.clear();
    fsMock.files.add(copiedAsset.uri);
    fsMock.files.add(outOfScopeAsset.uri);
    fsMock.files.add(nonUuidCacheAsset.uri);
    fsMock.delete.mockReset();
    vi.mocked(DocumentPicker.getDocumentAsync).mockReset();
  });

  afterEach(() => {
    setDiagnosticWriter(null);
    focusManager.setFocused(undefined);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('cancels before opening the picker when signal is already aborted', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();
    const pick = vi.mocked(DocumentPicker.getDocumentAsync);
    const consume = vi.fn();
    await expect(
      withPickedAttachmentCopies({ type: 'image/*', maxBytes: 1024, signal: controller.signal }, consume)
    ).rejects.toBeInstanceOf(RequestCanceledError);
    expectNoCalls({ pick, consume, delete: fsMock.delete });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('explains a native file count rejection when the caller has no custom limit message', async () => {
    const consume = vi.fn();
    vi.mocked(DocumentPicker.getDocumentAsync).mockRejectedValueOnce({ code: 'ERR_PICKER_FILE_COUNT' });
    await expect(
      withPickedAttachmentCopies(
        { type: 'image/*', maxFiles: 1, maxBytes: 1024, signal: new AbortController().signal },
        consume
      )
    ).rejects.toThrow('选择的文件数量超出上限');
    expectNoCalls({ consume, delete: fsMock.delete });
  });

  function pickInBackground() {
    vi.useFakeTimers();
    const controller = new AbortController();
    focusManager.setFocused(false);
    const unsubscribeSpies = spyOnFocusUnsubscribe();
    const pick = vi.mocked(DocumentPicker.getDocumentAsync);
    pick.mockResolvedValue({
      canceled: false,
      assets: [copiedAsset, outOfScopeAsset, nonUuidCacheAsset]
    });
    const consume = vi.fn(async (selected: DocumentPicker.DocumentPickerResult) => {
      expect(selected.canceled).toBe(false);
      expect(fsMock.files.has(copiedAsset.uri)).toBe(true);
      expect(fsMock.delete).not.toHaveBeenCalled();
      return 'uploaded';
    });
    const result = withPickedAttachmentCopies({ type: 'image/*', maxBytes: 1024, signal: controller.signal }, consume);
    function expectCleanup() {
      expect(pick).toHaveBeenCalledTimes(1);
      expect(unsubscribeSpies).toHaveLength(1);
      expect(unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
      expect(fsMock.delete).toHaveBeenCalledTimes(1);
      expect(fsMock.delete).toHaveBeenCalledWith(copiedAsset.uri);
      expect(fsMock.files.has(copiedAsset.uri)).toBe(false);
      expect(fsMock.files.has(outOfScopeAsset.uri)).toBe(true);
      expect(fsMock.files.has(nonUuidCacheAsset.uri)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
    return { controller, consume, result, expectCleanup };
  }

  it.each(['timeout', 'abort'])('cancels the foreground wait on %s and deletes only picker copies', async (reason) => {
    const events: DiagnosticEvent[] = [];
    setDiagnosticWriter((event) => {
      events.push(event);
    });
    const { controller, consume, result, expectCleanup } = pickInBackground();
    const canceled = expect(result).rejects.toBeInstanceOf(RequestCanceledError);
    if (reason === 'timeout') await vi.advanceTimersByTimeAsync(5000);
    else {
      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.getTimerCount()).toBe(1);
      controller.abort();
    }
    await canceled;
    expect(events.filter((event) => event.operation === 'pick-attachment')).toMatchObject([
      { phase: 'intent', provider: 'document-picker' },
      { phase: 'finish', outcome: 'success', isFocused: false, isAborted: false }
    ]);
    expect(JSON.stringify(events)).not.toMatch(/photo\.jpg|storage\/emulated|DocumentPicker\//);
    expect(consume).not.toHaveBeenCalled();
    expectCleanup();
  });

  it('resumes on foreground within 5s, keeps cache copy during consume, then cleans up', async () => {
    const { result, consume, expectCleanup } = pickInBackground();
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.getTimerCount()).toBe(1);
    focusManager.setFocused(true);
    await expect(result).resolves.toBe('uploaded');
    expect(consume).toHaveBeenCalledTimes(1);
    expectCleanup();
  });

  it('deletes cache copies without masking consume errors when cleanup throws', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    focusManager.setFocused(true);
    const pick = vi.mocked(DocumentPicker.getDocumentAsync);
    pick.mockResolvedValue({
      canceled: false,
      assets: [copiedAsset, outOfScopeAsset]
    });
    fsMock.delete.mockImplementationOnce(() => {
      throw new Error('unlink failed');
    });
    const consume = vi.fn(async () => {
      throw new Error('upload failed');
    });
    await expect(
      withPickedAttachmentCopies({ type: 'image/*', maxBytes: 1024, signal: controller.signal }, consume)
    ).rejects.toThrow('upload failed');
    expect(fsMock.delete).toHaveBeenCalledTimes(1);
    expect(fsMock.delete).toHaveBeenCalledWith(copiedAsset.uri);
    expect(fsMock.files.has(outOfScopeAsset.uri)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
