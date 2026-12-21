import { afterEach, beforeEach, jest } from '@jest/globals';
import { NativeModules } from 'react-native';
import {
  getReadNetworkRuntimeSnapshot,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import { mockFetchSvgDocument } from '../svgDocumentFixture';
import { act } from '../render';

export function rotateNodeSeekRuntime(generation = getReadNetworkRuntimeSnapshot().generation + 1) {
  return act(() => publishReadNetworkRuntimeRotation(generation, 'nodeseek'));
}

export async function withFakeMediaTimers(run: () => Promise<void>, systemTime?: number) {
  jest.useFakeTimers();
  if (systemTime !== undefined) jest.setSystemTime(systemTime);
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}

export type FetchSpy = jest.SpiedFunction<typeof global.fetch>;

export async function withMockFetch(run: (spy: FetchSpy) => Promise<void>) {
  const fetchSpy = jest.spyOn(global, 'fetch');
  try {
    await run(fetchSpy);
  } finally {
    fetchSpy.mockRestore();
  }
}

export function svgResponse(
  svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>',
  type = 'image/svg+xml'
) {
  return new Response(svg, { headers: { 'content-type': type } });
}

export const svgPosterUrl = 'file:///cache/complex-svg-poster.png';

export function setupSvgRenderer() {
  const mockRenderSvgPoster = jest.fn(async (_svgBase64: string, _cacheKey: string) => ({
    documentHeight: 1025,
    documentWidth: 920,
    height: 1025,
    uri: svgPosterUrl,
    width: 920
  }));
  let original: PropertyDescriptor | undefined;
  beforeEach(() => {
    mockRenderSvgPoster.mockClear();
    original = Object.getOwnPropertyDescriptor(NativeModules, 'SvgRendererModule');
    Object.defineProperty(NativeModules, 'SvgRendererModule', {
      configurable: true,
      enumerable: original?.enumerable ?? true,
      writable: true,
      value: { fetchSvgDocument: mockFetchSvgDocument, renderPoster: mockRenderSvgPoster, cancelSvgRequest: jest.fn() }
    });
  });
  afterEach(() => {
    if (original) Object.defineProperty(NativeModules, 'SvgRendererModule', original);
    else delete NativeModules.SvgRendererModule;
  });
  return mockRenderSvgPoster;
}
