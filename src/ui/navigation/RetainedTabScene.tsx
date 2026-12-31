import { useRoute, type RouteProp } from '@react-navigation/native';
import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from 'react';
import { Platform, requireNativeComponent, type ViewProps } from 'react-native';
import { InnerScreen } from 'react-native-screens';
import NativeScreens from 'react-native-screens/src/fabric/NativeScreensModule';
import DelayedFreeze from 'react-native-screens/src/components/helpers/DelayedFreeze';
import type { RootStackParamList } from './appRouteTypes';
import { transitionTargets } from './transitionTargets';

type ScreenRef = ComponentRef<typeof InnerScreen>;
type ScreenProps = ComponentPropsWithoutRef<typeof InnerScreen>;

export const RootStackScreen = forwardRef<ScreenRef, ScreenProps>(function RootStackScreen(props, ref) {
  const route = useRoute<RouteProp<RootStackParamList>>();
  if (Platform.OS === 'android' && props.isNativeStack && route.key === props.screenId) {
    switch (route.name) {
      case 'MainTabs':
        return (
          <InnerScreen {...props} ref={ref} retentionAnchorID={transitionTargets.feedList} pixelAlignedPush="source" />
        );
      case 'Topic':
        return (
          <InnerScreen
            {...props}
            ref={ref}
            retainPreviousScreen
            hideOnRemovalID={transitionTargets.topicSvgOverlay}
            revealOnRemovalID={transitionTargets.topicSvgPoster}
          />
        );
      case 'Library':
        return <InnerScreen {...props} ref={ref} pixelAlignedPush="target" />;
    }
  }
  return <InnerScreen {...props} ref={ref} />;
});

const RetainedTabScene = requireNativeComponent<ViewProps & { sceneState?: 'active' | 'retained' | 'hidden' }>(
  'WzRetainedTabScene'
);
export const MainTabScreen = forwardRef<ScreenRef, ScreenProps>(function MainTabScreen(props, ref) {
  if (Platform.OS !== 'android' || props.enabled !== false || typeof props.activityState !== 'number') {
    return <InnerScreen {...props} ref={ref} />;
  }
  const inactive = props.activityState === 0;
  const sceneState = !inactive ? 'active' : props.freezeOnBlur ? 'hidden' : 'retained';
  return (
    <RetainedTabScene
      ref={ref}
      style={props.style}
      sceneState={sceneState}
      pointerEvents={inactive ? 'none' : props.pointerEvents}
      importantForAccessibility={inactive ? 'no-hide-descendants' : 'auto'}
    >
      {props.freezeOnBlur ? (
        <DelayedFreeze freeze={props.shouldFreeze ?? inactive}>{props.children}</DelayedFreeze>
      ) : (
        props.children
      )}
    </RetainedTabScene>
  );
});

export function startRetainedPop(screenKey: string, rootKey: string) {
  NativeScreens?.startRetainedPop?.(screenKey, rootKey);
}
