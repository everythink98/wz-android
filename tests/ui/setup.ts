import 'react-native-gesture-handler/jestSetup';
import { NativeModules } from 'react-native';
import { appQueryClient } from '@/platform/query/serverState';
import { endForumWrites } from '../../src/forum/forumWrites';

jest.mock('react-native-keyboard-controller', () => require('./keyboardControllerMock').default);

jest.mock('lucide-react-native', () => require('../helpers/lucideMock').createNullLucideIcons());

jest.mock('react-native-safe-area-context', () => {
  const React = require('react') as typeof import('react');
  const actual = jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context');
  return {
    ...actual,
    // Native layout never emits the first safe-area measurement in Jest.
    SafeAreaProvider: (props: import('react-native-safe-area-context').SafeAreaProviderProps) => {
      const parent = React.useContext(actual.SafeAreaInsetsContext);
      const initialMetrics =
        props.initialMetrics ??
        (parent
          ? undefined
          : {
              frame: { x: 0, y: 0, width: 390, height: 844 },
              insets: { top: 0, bottom: 0, left: 0, right: 0 }
            });
      return React.createElement(actual.SafeAreaProvider, { ...props, initialMetrics });
    },
    useSafeAreaInsets: () => React.useContext(actual.SafeAreaInsetsContext) ?? { top: 0, bottom: 0, left: 0, right: 0 }
  };
});

jest.mock('expo-video', () => ({
  createVideoPlayer: jest.fn(),
  VideoView: () => null,
  useVideoPlayer: () => ({ pause: jest.fn(), play: jest.fn(), playing: false })
}));

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest'));

jest.mock('react-native/Libraries/Components/Switch/AndroidSwitchNativeComponent', () => {
  const React = require('react') as typeof import('react');
  const actual = jest.requireActual<Record<string, unknown>>(
    'react-native/Libraries/Components/Switch/AndroidSwitchNativeComponent'
  );
  const { default: mockNativeComponent } = jest.requireActual<{
    default: (name: string) => React.ComponentType<Record<string, unknown>>;
  }>('@react-native/jest-preset/jest/mockNativeComponent');
  const NativeSwitch = mockNativeComponent('RCTSwitch');
  return {
    ...actual,
    __esModule: true,
    default: React.forwardRef(function MockAndroidSwitch(
      props: Record<string, unknown>,
      ref: React.ForwardedRef<unknown>
    ) {
      // RNTL's shared switch host exposes Android's intrinsic checked/disabled state.
      return React.createElement(NativeSwitch, { ...props, value: props.on, disabled: props.enabled === false, ref });
    })
  };
});

NativeModules.NetworkProxyModule = {
  ...NativeModules.NetworkProxyModule,
  getDefaultWebViewUserAgent: jest.fn(async () => 'native-provider-user-agent')
};

jest.mock('react-native-webview', () =>
  require('./webViewMock').createWebViewMock({ defaultTestID: 'mock-webview', exposeMethodProps: true })
);

const defaultOptions = appQueryClient.getDefaultOptions();
appQueryClient.setDefaultOptions({
  ...defaultOptions,
  mutations: {
    ...defaultOptions.mutations,
    gcTime: Infinity
  },
  queries: {
    ...defaultOptions.queries,
    gcTime: Infinity
  }
});

// Resolve once per suite, after its native and scheduler mocks have been registered.
type NativeTesting = typeof import('@testing-library/react-native/pure');
let nativeTesting: NativeTesting | undefined;

afterEach(async () => {
  nativeTesting ??= jest.requireActual<NativeTesting>('@testing-library/react-native/pure');
  await nativeTesting.cleanup();
  endForumWrites(appQueryClient);
  appQueryClient.clear();
});

afterAll(() => {
  appQueryClient.clear();
});
