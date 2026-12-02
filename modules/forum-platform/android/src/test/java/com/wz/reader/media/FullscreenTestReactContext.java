package com.wz.reader;

import android.app.Activity;
import com.facebook.react.bridge.BridgeReactContext;
import com.facebook.react.bridge.CatalystInstance;
import com.facebook.react.uimanager.events.BlackHoleEventDispatcher;
import com.facebook.react.uimanager.events.EventDispatcher;
import com.facebook.react.uimanager.events.EventDispatcherProvider;

final class FullscreenTestReactContext extends BridgeReactContext implements EventDispatcherProvider {
  private final Activity activity;

  FullscreenTestReactContext(Activity activity) {
    super(activity);
    this.activity = activity;
  }

  @Override public Activity getCurrentActivity() {
    return activity;
  }

  @Override public EventDispatcher getEventDispatcher() {
    return BlackHoleEventDispatcher.INSTANCE;
  }

  @Override public CatalystInstance getCatalystInstance() {
    // Native-only fixture. Expo view events accept an absent JavaScript bridge.
    return null;
  }
}
