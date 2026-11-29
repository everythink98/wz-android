import { requireNativeComponent, type ColorValue, type ViewProps } from 'react-native';

export const NativeListIcon = requireNativeComponent<
  ViewProps & { icon: 'history' | 'close' | 'reply' | 'view' | 'delete'; color: ColorValue }
>('WzSearchHistoryIcon');
