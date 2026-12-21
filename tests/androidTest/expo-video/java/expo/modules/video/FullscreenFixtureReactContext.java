package expo.modules.video;

import android.app.Activity;
import com.facebook.react.bridge.BridgeReactContext;
import com.facebook.react.bridge.CatalystInstance;
import com.facebook.react.uimanager.events.BlackHoleEventDispatcher;
import com.facebook.react.uimanager.events.EventDispatcher;
import com.facebook.react.uimanager.events.EventDispatcherProvider;

final class FullscreenFixtureReactContext extends BridgeReactContext implements EventDispatcherProvider {
  private final Activity activity;

  FullscreenFixtureReactContext(Activity activity) {
    super(activity);
    this.activity = activity;
  }

  @Override public Activity getCurrentActivity() { return activity; }
  @Override public EventDispatcher getEventDispatcher() { return BlackHoleEventDispatcher.INSTANCE; }
  @Override public CatalystInstance getCatalystInstance() { return null; }
}
