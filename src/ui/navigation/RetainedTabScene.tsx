import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from 'react';
import { Platform, requireNativeComponent, type ViewProps } from 'react-native';
import { InnerScreen } from 'react-native-screens';
import NativeScreens from 'react-native-screens/src/fabric/NativeScreensModule';
import DelayedFreeze from 'react-native-screens/src/components/helpers/DelayedFreeze';

const RetainedTabScene = requireNativeComponent<ViewProps & { sceneState?: 'active' | 'retained' | 'hidden' }>(
  'WzRetainedTabScene'
);
export const MainTabScreen = forwardRef<ComponentRef<typeof InnerScreen>, ComponentPropsWithoutRef<typeof InnerScreen>>(
  function MainTabScreen(props, ref) {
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
  }
);
export function startRetainedFeedReturn(topicKey: string, rootKey: string) {
  NativeScreens?.startRetainedFeedReturn?.(topicKey, rootKey);
}
