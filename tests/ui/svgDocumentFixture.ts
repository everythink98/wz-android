import { afterEach, jest } from '@jest/globals';
import { NativeModules } from 'react-native';

import type { SvgRendererNativeModule } from '@/platform/media/svgPosterRenderer';

export function svgResponse(svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>') {
  return { base64: Buffer.from(svg).toString('base64') };
}

export function setupSvgBridge() {
  const original = Object.getOwnPropertyDescriptor(NativeModules, 'SvgRendererModule');
  afterEach(() => {
    if (original) Object.defineProperty(NativeModules, 'SvgRendererModule', original);
    else delete NativeModules.SvgRendererModule;
  });
  return (methods: Partial<SvgRendererNativeModule>) => {
    const cancelSvgRequest = jest.fn<SvgRendererNativeModule['cancelSvgRequest']>();
    Object.defineProperty(NativeModules, 'SvgRendererModule', {
      configurable: true,
      writable: true,
      value: { ...methods, cancelSvgRequest }
    });
    return cancelSvgRequest;
  };
}
