import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { focusManager } from '@tanstack/react-query';
import * as DocumentPicker from 'expo-document-picker';
import { withPickedAttachmentCopies } from './pickedAttachmentCopies';
import { RequestCanceledError } from '@/platform/network/request';

const fsMock = vi.hoisted(() => ({
  files: new Set<string>(),
  delete: vi.fn<(uri: string) => void>()
}));

vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///cache' },
  Directory: class {
    readonly uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      const joined = parts
        .map((part, index) => {
          const text = typeof part === 'string' ? part : part.uri;
          return index === 0 ? text.replace(/\/+$/, '') : text.replace(/^\/+|\/+$/g, '');
        })
        .filter(Boolean)
        .join('/');
      this.uri = `${joined}/`;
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
}));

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
    expect(pick).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(fsMock.delete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels on 5s foreground timeout and deletes only DocumentPicker UUID cache copies', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    focusManager.setFocused(false);
    const unsubscribeSpies = spyOnFocusUnsubscribe();
    const pick = vi.mocked(DocumentPicker.getDocumentAsync);
    pick.mockResolvedValue({
      canceled: false,
      assets: [copiedAsset, outOfScopeAsset, nonUuidCacheAsset]
    });
    const consume = vi.fn();
    const result = withPickedAttachmentCopies({ type: 'image/*', maxBytes: 1024, signal: controller.signal }, consume);
    await Promise.all([expect(result).rejects.toBeInstanceOf(RequestCanceledError), vi.advanceTimersByTimeAsync(5000)]);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expect(unsubscribeSpies).toHaveLength(1);
    expect(unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    expect(fsMock.delete).toHaveBeenCalledTimes(1);
    expect(fsMock.delete).toHaveBeenCalledWith(copiedAsset.uri);
    expect(fsMock.files.has(copiedAsset.uri)).toBe(false);
    expect(fsMock.files.has(outOfScopeAsset.uri)).toBe(true);
    expect(fsMock.files.has(nonUuidCacheAsset.uri)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels mid-wait on signal.abort() and cleans up cache copies, listener, and timer', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    focusManager.setFocused(false);
    const unsubscribeSpies = spyOnFocusUnsubscribe();
    const pick = vi.mocked(DocumentPicker.getDocumentAsync);
    pick.mockResolvedValue({
      canceled: false,
      assets: [copiedAsset, outOfScopeAsset, nonUuidCacheAsset]
    });
    const consume = vi.fn();
    const result = withPickedAttachmentCopies({ type: 'image/*', maxBytes: 1024, signal: controller.signal }, consume);
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await expect(result).rejects.toBeInstanceOf(RequestCanceledError);
    expect(consume).not.toHaveBeenCalled();
    expect(unsubscribeSpies).toHaveLength(1);
    expect(unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    expect(fsMock.delete).toHaveBeenCalledTimes(1);
    expect(fsMock.delete).toHaveBeenCalledWith(copiedAsset.uri);
    expect(fsMock.files.has(copiedAsset.uri)).toBe(false);
    expect(fsMock.files.has(outOfScopeAsset.uri)).toBe(true);
    expect(fsMock.files.has(nonUuidCacheAsset.uri)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes on foreground within 5s, keeps cache copy during consume, then cleans up', async () => {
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
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.getTimerCount()).toBe(1);
    focusManager.setFocused(true);
    await expect(result).resolves.toBe('uploaded');
    expect(consume).toHaveBeenCalledTimes(1);
    expect(unsubscribeSpies).toHaveLength(1);
    expect(unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    expect(fsMock.delete).toHaveBeenCalledTimes(1);
    expect(fsMock.delete).toHaveBeenCalledWith(copiedAsset.uri);
    expect(fsMock.files.has(copiedAsset.uri)).toBe(false);
    expect(fsMock.files.has(outOfScopeAsset.uri)).toBe(true);
    expect(fsMock.files.has(nonUuidCacheAsset.uri)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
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
