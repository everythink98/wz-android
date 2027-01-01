import { alphaColor } from '@/ui/theme/tokens';
import { useEffect } from 'react';
import Animated, { useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { ActivityIndicator, View, type ColorValue, type StyleProp, type ViewStyle } from 'react-native';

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

function Sweep({ color }: { color: string }) {
  const sweep = useSharedValue(0);
  useEffect(() => {
    sweep.set(withRepeat(withTiming(1, { duration: 850 }), -1, true));
  }, [sweep]);
  const motion = useAnimatedStyle(() => ({ transform: [{ translateX: `${sweep.get() * 200}%` as const }] }));
  return <Animated.View style={[{ height: '100%', width: '33.33%', backgroundColor: color }, motion]} />;
}

export function ProgressBar({
  progress,
  color,
  style,
  ...props
}: {
  accessibilityLabel?: string;
  color: string;
  progress?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  return (
    <View
      {...props}
      accessible
      accessibilityRole="progressbar"
      accessibilityState={{ busy: true }}
      accessibilityValue={progress === undefined ? undefined : { min: 0, max: 100, now: Math.round(progress * 100) }}
      style={[{ height: 4, overflow: 'hidden', backgroundColor: alphaColor(color, 0.2) }, style]}
    >
      {progress === undefined ? (
        <Sweep color={color} />
      ) : (
        <View style={{ height: '100%', width: `${progress * 100}%`, backgroundColor: color }} />
      )}
    </View>
  );
}
