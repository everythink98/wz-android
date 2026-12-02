package com.swmansion.rnscreens;

import android.app.Application;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ScrollView;
import androidx.fragment.app.Fragment;
import androidx.fragment.app.FragmentActivity;
import com.facebook.react.ReactRootView;
import com.facebook.react.bridge.BridgeReactContext;
import com.facebook.react.internal.AndroidChoreographerProvider;
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests;
import com.facebook.react.modules.core.ReactChoreographer;
import com.facebook.react.uimanager.ThemedReactContext;
import com.facebook.react.uimanager.events.EventDispatcher;
import com.facebook.react.uimanager.events.EventDispatcherProvider;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, application = Application.class)
public class RetainedFeedStackTest {
  @Test public void keepsTheSameNativeFeedUnderOneTopicAndExposesItOnBack() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      Fragment home = fixture.tabs.getFragment();
      View original = home.requireView();

      fixture.push("Topic-first");
      assertTrue("Feed must stay attached when covered by a single Topic", home.isAdded());
      assertTrue(home.isHidden());
      assertFalse(home.isResumed());
      assertSame(original, home.requireView());
      assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
          fixture.tabs.getImportantForAccessibility());
      assertEquals(ViewGroup.FOCUS_BLOCK_DESCENDANTS, fixture.tabs.getDescendantFocusability());

      fixture.stack.removeScreenAt(1);
      fixture.stack.performUpdates();
      assertFalse(home.isHidden());
      assertTrue(home.isResumed());
      assertSame(original, home.requireView());
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
      assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO, fixture.tabs.getImportantForAccessibility());
      assertEquals(ViewGroup.FOCUS_AFTER_DESCENDANTS, fixture.tabs.getDescendantFocusability());
    }
  }

  @Test public void aDifferentTabOrADeeperStackUsesNormalFragmentRemoval() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), false);
      fixture.push("Topic-first");
      assertFalse(fixture.tabs.getFragment().isAdded());
    }
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      fixture.push("Topic-first");
      fixture.push("Topic-second");
      assertFalse(fixture.tabs.getFragment().isAdded());
      fixture.stack.removeScreenAt(2);
      fixture.stack.performUpdates();
      fixture.stack.removeScreenAt(1);
      fixture.stack.performUpdates();
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
      assertTrue("The re-added Feed must receive resumed lifecycle events", fixture.tabs.getFragment().isResumed());
    }
  }

  private ActivityController<FragmentActivity> activity() {
    ReactNativeFeatureFlagsForTests.INSTANCE.setUp();
    ReactChoreographer.initialize(AndroidChoreographerProvider.getInstance());
    ActivityController<FragmentActivity> controller = Robolectric.buildActivity(FragmentActivity.class);
    controller.get().setTheme(R.style.custom);
    return controller.setup();
  }

  private static final class Fixture {
    final ThemedReactContext context;
    final ScreenStack stack;
    final Screen tabs;

    Fixture(FragmentActivity activity, boolean feedVisible) {
      context = new ThemedReactContext(new TestReactContext(activity), activity, "RetainedFeedStackTest", 1);
      ReactRootView root = new ReactRootView(activity);
      stack = new ScreenStack(context);
      stack.setId(View.generateViewId());
      root.addView(stack);
      activity.setContentView(root);
      tabs = screen("MainTabs-root");
      ScrollView feed = new ScrollView(context);
      feed.setVisibility(feedVisible ? View.VISIBLE : View.INVISIBLE);
      feed.setTag(com.facebook.react.R.id.view_tag_native_id, "wz-retained-feed-scroll");
      tabs.addView(feed);
      stack.addScreen(tabs, 0);
      stack.performUpdates();
    }

    Screen screen(String id) {
      Screen screen = new Screen(context);
      screen.setId(View.generateViewId());
      screen.setScreenId(id);
      screen.setActivityState(Screen.ActivityState.ON_TOP);
      screen.setStackAnimation(Screen.StackAnimation.SLIDE_FROM_RIGHT);
      return screen;
    }

    void push(String id) {
      stack.addScreen(screen(id), stack.getScreenCount());
      stack.performUpdates();
    }
  }

  @SuppressWarnings("deprecation")
  private static final class TestReactContext extends BridgeReactContext implements EventDispatcherProvider {
    TestReactContext(FragmentActivity activity) {
      super(activity);
    }

    @Override public void runOnUiQueueThread(Runnable runnable) {
      new Handler(Looper.getMainLooper()).post(runnable);
    }

    @Override public EventDispatcher getEventDispatcher() {
      return null;
    }
  }
}
