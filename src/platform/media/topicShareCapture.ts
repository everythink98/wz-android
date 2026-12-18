import { requireOptionalNativeModule } from 'expo';
import { Image, type ImageRef } from 'expo-image';
import { findNodeHandle, type ImageURISource, type ScrollViewInstance } from 'react-native';
import { RequestCanceledError, RequestTimeoutError } from '@/platform/network/request';

interface NativeTopicShareCapture {
  createImageLoad(): string;
  cancelImageLoad(id: string): void;
  loadImage(
    id: string,
    source: ImageURISource,
    maxWidth: number,
    maxHeight: number,
    packOriginal: boolean
  ): Promise<ImageRef | null>;
  createCapture(): string;
  capture(id: string, tag: number): Promise<{ uri: string; width: number; height: number }>;
  cancelCapture(id: string): void;
  releaseCapture(id: string): void;
}

export async function loadTopicShareImage(
  source: ImageURISource,
  size: { maxWidth: number; maxHeight: number },
  signal: AbortSignal,
  packOriginal = false
) {
  if (signal.aborted) throw new RequestCanceledError();
  const native = requireOptionalNativeModule<NativeTopicShareCapture>('TopicShareCapture');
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

export async function captureLongTopicImage(view: ScrollViewInstance | null, signal: AbortSignal) {
  if (signal.aborted) throw new Error('图片生成已取消');
  const native = requireOptionalNativeModule<NativeTopicShareCapture>('TopicShareCapture');
  if (!native) throw new Error('当前安装包不支持生成高清图片，请更新后重试。');
  const tag = findNodeHandle(view);
  if (!tag || tag <= 0) throw new Error('正文尚未完成排版，请重试。');
  const id = native.createCapture();
  const cancel = () => native.cancelCapture(id);
  signal.addEventListener('abort', cancel);
  try {
    const { uri } = await native.capture(id, tag);
    if (signal.aborted) throw new Error('图片生成已取消');
    return { uri, release: () => native.releaseCapture(id) };
  } catch (error) {
    native.releaseCapture(id);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
