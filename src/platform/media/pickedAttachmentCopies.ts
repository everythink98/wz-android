import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { focusManager } from '@tanstack/react-query';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';

type AttachmentPickerOptions = NonNullable<DocumentPicker.DocumentPickerOptions['copyLimits']> & {
  type: string;
  signal: AbortSignal;
  multiple?: boolean;
  maxFilesMessage?: string;
};

export async function withPickedAttachmentCopies<T>(
  { type, signal, multiple = false, maxFilesMessage, ...copyLimits }: AttachmentPickerOptions,
  consume: (result: DocumentPicker.DocumentPickerResult) => T | Promise<T>
): Promise<T> {
  if (signal.aborted) throw new RequestCanceledError();
  const trace = beginDiagnosticTrace('media', 'pick-attachment', { provider: 'document-picker' });
  let result: DocumentPicker.DocumentPickerResult;
  try {
    result = await DocumentPicker.getDocumentAsync({
      type,
      multiple,
      copyToCacheDirectory: true,
      copyLimits
    });
  } catch (error) {
    finishDiagnosticTrace(trace, 'failure', { isAborted: signal.aborted });
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_PICKER_FILE_COUNT') {
      throw new Error(maxFilesMessage || '选择的文件数量超出上限', { cause: error });
    }
    throw error;
  }
  try {
    const isFocused = focusManager.isFocused();
    finishDiagnosticTrace(trace, result.canceled ? 'canceled' : 'success', {
      isAborted: signal.aborted,
      isFocused
    });
    if (!result.canceled && !isFocused) {
      // Android can deliver the picker result before React Native reports the app active.
      const foreground = Promise.withResolvers<void>();
      const unsubscribe = focusManager.subscribe((focused) => {
        if (focused) foreground.resolve();
      });
      try {
        await withAbortableTimeout(foreground.promise, {
          signal,
          timeoutMs: 5_000,
          timeoutError: () => new RequestCanceledError()
        });
      } finally {
        unsubscribe();
      }
    }
    if (signal.aborted) throw new RequestCanceledError();
    return await consume(result);
  } finally {
    if (!result.canceled) {
      for (const asset of result.assets ?? []) {
        try {
          const pickerDirectory = new Directory(Paths.cache, 'DocumentPicker');
          const prefix = `${pickerDirectory.uri.replace(/\/$/, '')}/`;
          if (!asset.uri.startsWith(prefix)) continue;
          const name = decodeURIComponent(asset.uri.slice(prefix.length));
          if (name.includes('\0') || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[^/\\]*$/i.test(name)) continue;
          const file = new File(asset.uri);
          if (file.exists) file.delete();
        } catch {
          // The cache cleanup must not replace a confirmed upload or the consumer's error.
        }
      }
    }
  }
}
