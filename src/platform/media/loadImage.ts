import { requireOptionalNativeModule } from 'expo';
import { Image, type ImageRef } from 'expo-image';
import type { ImageURISource } from 'react-native';
import { RequestCanceledError, RequestTimeoutError } from '@/platform/network/request';

interface NativeImageLoader {
  createImageLoad(): string;
  cancelImageLoad(id: string): void;
  loadImage(
    id: string,
    source: ImageURISource,
    maxWidth: number,
    maxHeight: number,
    packOriginal: boolean
  ): Promise<ImageRef | null>;
}

export async function loadImage(
  source: ImageURISource,
  size: { maxWidth: number; maxHeight: number },
  signal: AbortSignal,
  packOriginal = false
) {
  if (signal.aborted) throw new RequestCanceledError();
  const native = requireOptionalNativeModule<NativeImageLoader>('TopicShareCapture');
  if (!native?.createImageLoad) return Image.loadAsync(source, size);
  const id = native.createImageLoad();
  const cancel = () => native.cancelImageLoad(id);
  signal.addEventListener('abort', cancel);
  try {
    const image = await native.loadImage(id, source, size.maxWidth, size.maxHeight, packOriginal);
    if (!image) throw new RequestTimeoutError();
    return image;
  } catch (error) {
    // A bridge argument conversion failure can happen before native takes ownership.
    if (!signal.aborted) cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
