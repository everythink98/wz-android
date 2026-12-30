import { NativeModules } from 'react-native';

export function isolateNetworkProxyModule() {
  const original = Object.getOwnPropertyDescriptor(NativeModules, 'NetworkProxyModule');
  // React Native's lazy setter caches any module assigned through it.
  Object.defineProperty(NativeModules, 'NetworkProxyModule', {
    configurable: true,
    enumerable: original?.enumerable ?? true,
    writable: true,
    value: NativeModules.NetworkProxyModule
  });
  return () => {
    if (original) Object.defineProperty(NativeModules, 'NetworkProxyModule', original);
    else delete NativeModules.NetworkProxyModule;
  };
}
