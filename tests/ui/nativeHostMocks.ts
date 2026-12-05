import type { ScrollViewInstance, TextInputInstance, TextInputProps, ViewInstance } from 'react-native';

// The RN Jest preset implements these three host components as React classes.
// Its instance methods receive the same ref as the mounted component.
type PresetHost<Methods> = { default: { prototype: Methods } };

export function presetNativeTag(component: unknown) {
  if (
    component &&
    typeof component === 'object' &&
    '_nativeTag' in component &&
    typeof component._nativeTag === 'number'
  ) {
    return component._nativeTag;
  }
}

export function getNativeAnimatedStyle(component: { props: Record<string, unknown> }) {
  return jest
    .requireActual<typeof import('react-native-reanimated/lib/typescript/jestUtils/index.native')>(
      'react-native-reanimated'
    )
    .getAnimatedStyle(component);
}

export const nativeHostMocks = {
  get view() {
    return jest.requireMock<PresetHost<Pick<ViewInstance, 'measure' | 'measureInWindow' | 'measureLayout'>>>(
      'react-native/Libraries/Components/View/View'
    ).default.prototype;
  },
  get scrollView() {
    return jest.requireMock<PresetHost<Pick<ScrollViewInstance, 'scrollTo' | 'scrollToEnd'>>>(
      'react-native/Libraries/Components/ScrollView/ScrollView'
    ).default.prototype;
  },
  get textInput() {
    return jest.requireMock<
      PresetHost<Pick<TextInputInstance, 'blur' | 'focus' | 'setSelection'> & { readonly props: TextInputProps }>
    >('react-native/Libraries/Components/TextInput/TextInput').default.prototype;
  }
};
