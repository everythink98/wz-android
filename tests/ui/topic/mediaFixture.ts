import { beforeEach, jest } from '@jest/globals';
import {
  currentReadNetworkRuntimeGeneration,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import type { SvgRendererNativeModule } from '@/platform/media/svgPosterRenderer';
import { setupSvgBridge } from '../svgDocumentFixture';
import { act } from '../render';

export function rotateNodeSeekRuntime(generation = currentReadNetworkRuntimeGeneration() + 1) {
  return act(() => publishReadNetworkRuntimeRotation(generation, 'nodeseek'));
}

export { withFakeTimers as withFakeMediaTimers } from './withFakeTimers';

export const svgPosterUrl = 'file:///cache/complex-svg-poster.png';

export function setupSvgRenderer() {
  const install = setupSvgBridge();
  const fetchSvgDocument = jest.fn<SvgRendererNativeModule['fetchSvgDocument']>();
  const renderPoster = jest.fn<SvgRendererNativeModule['renderPoster']>();
  const poster = {
    documentHeight: 1025,
    documentWidth: 920,
    height: 1025,
    uri: svgPosterUrl,
    width: 920
  };
  beforeEach(() => {
    fetchSvgDocument.mockReset().mockResolvedValue(null);
    renderPoster.mockReset().mockResolvedValue(poster);
    install({ fetchSvgDocument, renderPoster });
  });
  return { fetchSvgDocument, renderPoster };
}
