import { ActivityIndicator, type ColorValue } from 'react-native';

export function BusyIndicator({
  accessible = true,
  animating = true,
  size = 24,
  ...props
}: {
  accessible?: boolean;
  animating?: boolean;
  color: ColorValue;
  size?: number;
  testID?: string;
}) {
  return (
    <ActivityIndicator
      {...props}
      accessible={accessible}
      accessibilityRole="progressbar"
      accessibilityState={{ busy: animating }}
      size={size}
      animating={animating}
    />
  );
}
