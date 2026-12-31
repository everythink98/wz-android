package com.swmansion.rnscreens;

import android.app.Application;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.ScrollView;
import androidx.fragment.app.Fragment;
import androidx.fragment.app.FragmentActivity;
import com.facebook.react.ReactRootView;
import com.facebook.react.bridge.BridgeReactContext;
import com.facebook.react.internal.AndroidChoreographerProvider;
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests;
import com.facebook.react.modules.core.ReactChoreographer;
import com.facebook.react.uimanager.ThemedReactContext;
import com.facebook.react.uimanager.ViewManagerDelegate;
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

      fixture.push("first-key");
      assertTrue("Feed must stay attached when covered by a single Topic", home.isAdded());
      assertTrue(home.isHidden());
      assertFalse(home.isResumed());
      assertSame(original, home.requireView());
      assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
          fixture.tabs.getImportantForAccessibility());
      assertEquals(ViewGroup.FOCUS_BLOCK_DESCENDANTS, fixture.tabs.getDescendantFocusability());

      fixture.remove(1);
      assertFalse(home.isHidden());
      assertTrue(home.isResumed());
      assertSame(original, home.requireView());
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
      assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO, fixture.tabs.getImportantForAccessibility());
      assertEquals(ViewGroup.FOCUS_AFTER_DESCENDANTS, fixture.tabs.getDescendantFocusability());
    }
  }

  @Test public void routeNamesAloneDoNotEnableRetention() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      fixture.tabs.setScreenId("MainTabs-root");
      Screen next = fixture.screen("Topic-first");
      fixture.stack.addScreen(next, 1);
      fixture.stack.performUpdates();
      assertFalse(fixture.tabs.getFragment().isAdded());
    }
  }

  @Test public void aDifferentTabOrADeeperStackUsesNormalFragmentRemoval() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), false);
      fixture.push("first-key");
      assertFalse(fixture.tabs.getFragment().isAdded());
    }
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      fixture.push("first-key");
      fixture.push("second-key");
      assertFalse(fixture.tabs.getFragment().isAdded());
      fixture.remove(2);
      fixture.remove(1);
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
      assertTrue("The re-added Feed must receive resumed lifecycle events", fixture.tabs.getFragment().isResumed());
    }
  }

  @Test public void confirmedBackResumesTheMatchingFeedOnceBeforeFabricReleasesTheTag() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      Fragment home = fixture.tabs.getFragment();
      View original = home.requireView();
      fixture.push("first-key");
      fixture.settle();
      Screen topic = fixture.stack.getTopScreen();
      assertEquals(0f, original.getAlpha(), 0f);
      assertEquals(com.facebook.react.uimanager.PointerEvents.NONE,
          ((com.facebook.react.uimanager.ReactPointerEventsView) original).getPointerEvents());
      int[] resumes = {0};
      controller.get().getSupportFragmentManager().registerFragmentLifecycleCallbacks(
          new androidx.fragment.app.FragmentManager.FragmentLifecycleCallbacks() {
            @Override public void onFragmentResumed(androidx.fragment.app.FragmentManager fm, Fragment f) {
              if (f == home) resumes[0]++;
            }
          }, false);

      fixture.stack.startRetainedPop(topic, "other-key");
      assertSame("The current topic still owns the screen", topic, fixture.stack.getTopScreen());
      assertTrue(home.isHidden());

      fixture.stack.startRetainedPop(topic, "root-key");
      assertTrue(topic.isBeingRemoved());
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
      assertSame("Fabric must still own its child tag until mount", topic, fixture.stack.getScreenAt(1));
      assertEquals(1f, original.getAlpha(), 0f);
      assertEquals(com.facebook.react.uimanager.PointerEvents.BOX_NONE,
          ((com.facebook.react.uimanager.ReactPointerEventsView) original).getPointerEvents());
      assertTrue(home.isResumed());
      assertFalse(home.isHidden());
      assertSame(original, home.requireView());
      assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO, fixture.tabs.getImportantForAccessibility());

      topic.markAsBeingRemoved();
      topic.startRemovalTransition();
      fixture.stack.onChildUpdate();
      fixture.stack.startRetainedPop(topic, "root-key");
      assertEquals(1, fixture.stack.getFragments().size());
      fixture.remove(1);
      fixture.settle();
      assertEquals(1, resumes[0]);
      assertEquals(1, fixture.stack.getScreenCount());
      assertSame(original, home.requireView());
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
    }
  }

  @Test public void onlyConfirmedBackReplacesThePlayingSvgWithItsPoster() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      fixture.push("first-key");
      Screen topic = fixture.stack.getTopScreen();
      FrameLayout row = new FrameLayout(fixture.context);
      ImageView poster = new ImageView(fixture.context);
      poster.setTag(com.facebook.react.R.id.view_tag_native_id, "still");
      poster.setAlpha(0f);
      FrameLayout overlay = new FrameLayout(fixture.context);
      overlay.setTag(com.facebook.react.R.id.view_tag_native_id, "moving");
      ImageView unrelated = new ImageView(fixture.context);
      unrelated.setAlpha(0f);
      row.addView(poster);
      row.addView(overlay);
      row.addView(unrelated);
      topic.addView(row);
      fixture.settle();

      fixture.stack.startRetainedPop(topic, "other-key");
      assertSame(topic, fixture.stack.getTopScreen());
      assertEquals(View.VISIBLE, overlay.getVisibility());
      assertEquals(0f, poster.getAlpha(), 0f);

      fixture.stack.startRetainedPop(topic, "root-key");
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
      assertEquals(View.INVISIBLE, overlay.getVisibility());
      assertEquals(View.VISIBLE, poster.getVisibility());
      assertEquals(1f, poster.getAlpha(), 0f);
      assertEquals(View.VISIBLE, unrelated.getVisibility());
      assertEquals(0f, unrelated.getAlpha(), 0f);
      fixture.remove(1);
      fixture.settle();
    }
  }

  @Test public void interruptedPushLeavesOnlyTheChosenScreenInteractive() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      View home = fixture.tabs.getFragment().requireView();
      fixture.push("first-key");
      home.clearAnimation();
      assertEquals(0f, home.getAlpha(), 0f);
      assertEquals(ViewGroup.FOCUS_BLOCK_DESCENDANTS, fixture.tabs.getDescendantFocusability());
      fixture.remove(1);
      fixture.settle();
      home.clearAnimation();
      assertSame(fixture.tabs, fixture.stack.getTopScreen());
      assertSame(home, fixture.tabs.getFragment().requireView());
      assertEquals(1f, home.getAlpha(), 0f);
      assertEquals(View.VISIBLE, home.getVisibility());
      assertEquals(ViewGroup.FOCUS_AFTER_DESCENDANTS, fixture.tabs.getDescendantFocusability());
    }
  }

  @Test public void staleRemovalCannotDismissTheNextTopic() {
    try (ActivityController<FragmentActivity> controller = activity()) {
      Fixture fixture = new Fixture(controller.get(), true);
      fixture.push("first-key");
      fixture.settle();
      Screen previous = fixture.stack.getTopScreen();
      previous.markAsBeingRemoved();
      previous.startRemovalTransition();
      fixture.remove(1);
      fixture.settle();
      fixture.push("second-key");
      fixture.settle();
      Screen current = fixture.stack.getTopScreen();
      fixture.stack.startRetainedPop(previous, "root-key");
      assertSame(current, fixture.stack.getTopScreen());
      assertTrue(fixture.tabs.getFragment().isHidden());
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
    final ViewManagerDelegate<Screen> props = new ScreenViewManager().getDelegate();

    Fixture(FragmentActivity activity, boolean feedVisible) {
      context = new ThemedReactContext(new TestReactContext(activity), activity, "RetainedFeedStackTest", 1);
      ReactRootView root = new ReactRootView(activity);
      stack = new ScreenStack(context);
      stack.setId(View.generateViewId());
      root.addView(stack);
      activity.setContentView(root);
      tabs = screen("root-key");
      props.setProperty(tabs, "retentionAnchorID", "list-underlay");
      ScrollView feed = new ScrollView(context);
      feed.setVisibility(feedVisible ? View.VISIBLE : View.INVISIBLE);
      feed.setTag(com.facebook.react.R.id.view_tag_native_id, "list-underlay");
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

    void settle() {
      org.robolectric.shadows.ShadowLooper.idleMainLooper(1, java.util.concurrent.TimeUnit.SECONDS);
      stack.measure(View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY),
          View.MeasureSpec.makeMeasureSpec(1920, View.MeasureSpec.EXACTLY));
      stack.layout(0, 0, 1080, 1920);
    }

    void push(String id) {
      Screen next = screen(id);
      props.setProperty(next, "retainPreviousScreen", true);
      props.setProperty(next, "hideOnRemovalID", "moving");
      props.setProperty(next, "revealOnRemovalID", "still");
      stack.addScreen(next, stack.getScreenCount());
      stack.performUpdates();
    }

    void remove(int index) {
      stack.removeScreenAt(index);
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
