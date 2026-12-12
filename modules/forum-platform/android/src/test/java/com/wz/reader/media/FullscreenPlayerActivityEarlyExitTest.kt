package com.wz.reader

import android.app.Application
import android.app.Activity
import android.app.PictureInPictureParams
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.os.Looper
import android.view.LayoutInflater
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.VideoSize
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import expo.modules.video.FullscreenPlayerActivity
import expo.modules.video.VideoView
import expo.modules.video.listeners.VideoManagerListener
import expo.modules.video.managers.VideoManager
import expo.modules.video.player.VideoPlayer
import java.lang.reflect.Proxy
import java.lang.ref.WeakReference
import java.time.Duration
import java.util.ArrayDeque
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, application = Application::class)
@LooperMode(LooperMode.Mode.PAUSED)
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class FullscreenPlayerActivityEarlyExitTest {
  @Test
  fun fullscreenShowsTheNativeBufferingSpinnerOnlyWhileTryingToPlay() {
    val context = RuntimeEnvironment.getApplication()
    val screen = LayoutInflater.from(context)
      .inflate(expo.modules.video.R.layout.fullscreen_player_activity, null)
    val target = screen.findViewById<ViewGroup>(expo.modules.video.R.id.player_view)
    val bufferingId = context.resources.getIdentifier("exo_buffering", "id", context.packageName)
    val spinner = requireNotNull(target.findViewById<View>(bufferingId))
    val player = object : SimpleBasePlayer(Looper.getMainLooper()) {
      private var playbackState = Player.STATE_BUFFERING
      private var playWhenReady = true

      override fun getState(): State = State.Builder()
        .setPlaylist(listOf(MediaItemData.Builder("sample").build()))
        .setPlaybackState(playbackState)
        .setPlayWhenReady(playWhenReady, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        .build()

      fun update(state: Int, play: Boolean) {
        playbackState = state
        playWhenReady = play
        invalidateState()
      }
    }
    val setPlayer = target.javaClass.getMethod("setPlayer", Player::class.java)
    setPlayer.invoke(target, player)
    try {
      assertEquals(View.VISIBLE, spinner.visibility)
      player.update(Player.STATE_BUFFERING, false)
      assertEquals(View.GONE, spinner.visibility)
      player.update(Player.STATE_READY, true)
      assertEquals(View.GONE, spinner.visibility)
    } finally {
      setPlayer.invoke(target, null)
    }
  }

  @Test
  fun fullscreenActivityHandlesThemeFontAndLanguageChangesInTheMergedManifest() {
    val context = RuntimeEnvironment.getApplication()
    val info = context.packageManager.getActivityInfo(ComponentName(context, FullscreenPlayerActivity::class.java), 0)
    val changes = ActivityInfo.CONFIG_UI_MODE or ActivityInfo.CONFIG_FONT_SCALE or
      ActivityInfo.CONFIG_LOCALE or ActivityInfo.CONFIG_LAYOUT_DIRECTION
    assertEquals(changes, info.configChanges and changes)
  }

  @Test
  fun inlineRecyclingDoesNotConfigurePictureInPictureUnlessRequested() {
    val activity = Robolectric.buildActivity(PictureInPictureHost::class.java).setup().get()
    shadowOf(activity.packageManager).setSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE, true)
    withVideoView(activity) { view, _ ->
      val root = FrameLayout(activity)
      activity.setContentView(root)
      root.addView(view)
      root.removeView(view)
      root.addView(view)
      assertTrue("Inline views never opted into PiP: ${activity.updates}", activity.updates.isEmpty())

      view.autoEnterPiP = true
      assertTrue(activity.updates.last())
      view.autoEnterPiP = false
      assertFalse(activity.updates.last())
      activity.updates.clear()
      root.removeView(view)
      assertTrue("PiP was already disabled", activity.updates.isEmpty())
    }
  }

  class PictureInPictureHost : Activity() {
    val updates = mutableListOf<Boolean>()
    override fun setPictureInPictureParams(params: PictureInPictureParams) {
      updates.add(params.isAutoEnterEnabled)
    }
  }

  @Test
  fun onlyAnUnclaimedLaunchExpiresAndTheNextLaunchCanStillBeClaimed() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    withVideoView(activity) { view, _ ->
      fun open(): String {
        view.enterFullscreen()
        assertTrue(view.isInFullscreen)
        return requireNotNull(shadowOf(activity).nextStartedActivity.getStringExtra(VideoManager.INTENT_FULLSCREEN_HANDOFF_KEY))
      }
      val suppressed = open()
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(16))
      assertFalse(view.isInFullscreen)
      assertNull("an unclaimed handoff must stop retaining the previous row", VideoManager.claimFullscreenHandoff(suppressed))
      val normal = open()
      val claimed = requireNotNull(VideoManager.claimFullscreenHandoff(normal))
      shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(16))
      assertTrue(view.isInFullscreen)
      assertSame(view, claimed.videoView)
      assertNull(VideoManager.claimFullscreenHandoff(normal))
      view.exitFullscreen(restorePlayer = false)
    }
  }

  @Test
  fun enteringFullscreenKeepsTheDisplayedFrameWhenTheInlineRowDetachesBeforeActivityCreation() {
    verifyDetachedEntry(hideBeforeClaim = false)
  }

  @Test
  fun aSourceHiddenBeforeFullscreenClaimsTheRowDoesNotShowThePreviousFrame() {
    verifyDetachedEntry(hideBeforeClaim = true)
  }

  private fun verifyDetachedEntry(hideBeforeClaim: Boolean) {
    val host = Robolectric.buildActivity(Activity::class.java).setup().get()
    withVideoView(host, useTextureView = true) { view, _ ->
      val root = FrameLayout(host)
      host.setContentView(root)
      root.addView(view)
      val inline = requireNotNull(view.findViewById<ViewGroup>(expo.modules.video.R.id.texture_player_view))
      val owner = TransitionFixture(inline).install()
      val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.BLUE) }
      // A previous paused return can still be covering the inline texture.
      owner.image.setImageBitmap(bitmap)
      view.shouldHideSurfaceView = false
      assertTrue(owner.image.isAttachedToWindow)
      view.enterFullscreen()
      val intent = requireNotNull(shadowOf(host).nextStartedActivity)
      if (hideBeforeClaim) view.shouldHideSurfaceView = true
      root.removeView(view)
      assertNull("The inline owner must have released its frame on detach", owner.image.drawable)

      val controller = Robolectric.buildActivity(FullscreenPlayerActivity::class.java, intent)
      try {
        val activity = controller.create().get()
        assertFalse(activity.isFinishing)
        val target = activity.findViewById<ViewGroup>(expo.modules.video.R.id.player_view)
        val overlay = TransitionFixture(target).overlay
        if (hideBeforeClaim) {
          assertEquals("Fullscreen must not resurrect a hidden source", 0, overlay.childCount)
        } else {
          assertEquals("The new Activity lost the frame already displayed at launch", 1, overlay.childCount)
          val displayed = (overlay.getChildAt(0) as ImageView).drawable as BitmapDrawable
          assertTrue(bitmap.sameAs(displayed.bitmap))
        }
      } finally {
        controller.destroy()
      }
    }
  }

  @Test
  fun losingTheFullscreenTextureDuringScaledReadbackStillRestoresTheInlinePlayer() {
    val controller = Robolectric.buildActivity(Activity::class.java).setup()
    val host = controller.get()
    val inline = host.layoutInflater.inflate(expo.modules.video.R.layout.texture_player_view, null) as ViewGroup
    val fullscreen = host.layoutInflater.inflate(expo.modules.video.R.layout.texture_player_view, null) as ViewGroup
    val type = inline.javaClass
    val bind = type.getMethod("setPlayer", Player::class.java)
    val boundPlayer = type.getMethod("getPlayer")
    val video = object : SimpleBasePlayer(Looper.getMainLooper()) {
      override fun getState(): State = State.Builder()
        .setPlaylist(listOf(MediaItemData.Builder("paused").build()))
        .setPlaybackState(Player.STATE_READY)
        .setVideoSize(VideoSize(320, 180))
        .build()
    }
    var attempts = 0
    val lost = object : TextureView(host) {
      override fun isAvailable() = true
      override fun getBitmap(width: Int, height: Int): Bitmap? {
        attempts++
        assertEquals(160, width)
        assertEquals(90, height)
        throw IllegalStateException("Texture was invalidated during readback")
      }
    }
    try {
      host.setContentView(inline)
      (type.getMethod("getVideoSurfaceView").invoke(inline) as TextureView).layout(0, 0, 160, 90)
      lost.layout(0, 0, 320, 180)
      bind.invoke(fullscreen, video)
      type.getDeclaredField("surfaceView").apply { isAccessible = true }.set(fullscreen, lost)
      Class.forName("expo.modules.video.FullscreenPlayerActivityKt")
        .getMethod("restoreInlinePlayerFrom", type, type, Player::class.java)
        .invoke(null, inline, fullscreen, video)
      assertEquals(1, attempts)
      assertSame(video, boundPlayer.invoke(inline))
      assertNull(boundPlayer.invoke(fullscreen))
    } finally {
      bind.invoke(inline, null)
      bind.invoke(fullscreen, null)
      controller.pause().stop().destroy()
    }
  }

  @Test
  fun switchingMediaOnTheSamePlayerDoesNotRecaptureThePreviousInlineOverlay() {
    val host = Robolectric.buildActivity(Activity::class.java).setup().get()
    withVideoView(host, useTextureView = true) { view, app ->
      val player = VideoPlayer(host, app, null)
      try {
        // ExoPlayer is an implementation dependency. Only use the public Media3 Player interface.
        val engine = VideoPlayer::class.java.getMethod("getPlayer").invoke(player) as Player
        view.videoPlayer = player
        host.setContentView(view)
        engine.setMediaItem(MediaItem.fromUri("file:///first.mp4"))
        val inline = requireNotNull(view.findViewById<ViewGroup>(expo.modules.video.R.id.texture_player_view))
        val owner = TransitionFixture(inline).install()
        owner.image.setImageBitmap(Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888))
        view.shouldHideSurfaceView = false
        view.enterFullscreen()

        val next = MediaItem.fromUri("file:///second.mp4")
        engine.setMediaItem(next)
        assertEquals(next, engine.currentMediaItem)
        assertFalse(view.shouldHideSurfaceView)
        assertTrue("The stale overlay must still be readable", owner.image.drawable != null)
        val controller = Robolectric.buildActivity(FullscreenPlayerActivity::class.java, shadowOf(host).nextStartedActivity)
        try {
          val activity = controller.create().get()
          assertFalse(activity.isFinishing)
          val target = activity.findViewById<ViewGroup>(expo.modules.video.R.id.player_view)
          assertEquals("A changed item must not read back the previous overlay", 0, TransitionFixture(target).overlay.childCount)
        } finally {
          controller.destroy()
          owner.release()
        }
      } finally {
        player.changeVideoView(null)
        view.videoPlayer = null
        player.close()
        shadowOf(Looper.getMainLooper()).idle()
      }
    }
  }

  private fun withVideoView(activity: Activity, useTextureView: Boolean = false, run: (VideoView, AppContext) -> Unit) {
    val react = FullscreenTestReactContext(activity)
    val context = AppContext(
      object : ModulesProvider { override fun getModulesMap(): Map<Class<out Module>, String?> = emptyMap() },
      expo.modules.core.ModuleRegistry(emptyList(), emptyList()), WeakReference(react)
    )
    VideoManager.onModuleCreated(context)
    try {
      val view = VideoView(react, context, useTextureView)
      try {
        run(view, context)
      } finally {
        VideoManager.unregisterVideoView(view)
      }
    } finally {
      VideoManager.onModuleDestroyed(context)
      activity.finish()
    }
  }

  @Test
  fun removingAListenerDuringForegroundDeliveryKeepsTheOtherListeners() {
    val observed = mutableListOf<String>()
    val first = object : VideoManagerListener {
      override fun onAppForegrounded() { observed.add("first"); VideoManager.unregisterListener(this) }
    }
    val second = object : VideoManagerListener {
      override fun onAppForegrounded() { observed.add("second") }
    }
    VideoManager.registerListener(first)
    VideoManager.registerListener(second)
    try {
      VideoManager.onAppForegrounded()
      assertEquals(listOf("first", "second"), observed)
    } finally {
      VideoManager.unregisterListener(first)
      VideoManager.unregisterListener(second)
    }
  }

  @Test
  fun missingTokenFinishesAndDestroysWithoutInitializedView() {
    val intent = Intent(RuntimeEnvironment.getApplication(), FullscreenPlayerActivity::class.java)
    val controller = Robolectric.buildActivity(FullscreenPlayerActivity::class.java, intent)
    try {
      val activity = controller.create().get()
      assertTrue(activity.isFinishing)
      activity.finish()
      assertTrue(activity.isFinishing)
    } finally {
      controller.destroy()
    }
  }

  @Test
  fun unclaimedTokenFinishesAndDestroysWithoutInitializedView() {
    val intent = Intent(RuntimeEnvironment.getApplication(), FullscreenPlayerActivity::class.java)
      .putExtra(VideoManager.INTENT_FULLSCREEN_HANDOFF_KEY, UUID.randomUUID().toString())
    val controller = Robolectric.buildActivity(FullscreenPlayerActivity::class.java, intent)
    try {
      val activity = controller.create().get()
      assertTrue(activity.isFinishing)
      activity.finish()
      assertTrue(activity.isFinishing)
    } finally {
      controller.destroy()
    }
  }

  @Test
  fun transitionFrameWaitsForTheDecoderAndBothCompositionCallbacks() {
    val fixture = TransitionFixture()
    val owner = fixture.install()
    try {
      assertSame(fixture.overlay, owner.image.parent)
      assertEquals(0, owner.image.pendingFrames)
      assertSame(owner.listener, fixture.added.single())

      owner.listener.onRenderedFirstFrame()
      owner.listener.onRenderedFirstFrame()
      assertEquals(1, owner.image.pendingFrames)
      assertSame(fixture.overlay, owner.image.parent)
      assertEquals(0, fixture.removals(owner))

      owner.image.advanceFrame()
      assertSame(fixture.overlay, owner.image.parent)
      assertEquals(0, owner.image.clears)
      assertEquals(1, owner.image.pendingFrames)

      owner.image.advanceFrame()
      assertNull(owner.image.parent)
      assertNull(owner.image.drawable)
      assertEquals(1, fixture.imageRemovals(owner.image))
      assertEquals(1, owner.image.clears)
      assertEquals(1, fixture.removals(owner))

      owner.listener.onRenderedFirstFrame()
      owner.listener.onPlayerError(frameError())
      owner.release()
      assertEquals(0, owner.image.pendingFrames)
      assertEquals(1, fixture.imageRemovals(owner.image))
      assertEquals(1, owner.image.clears)
      assertEquals(1, fixture.removals(owner))
    } finally {
      owner.release()
    }
  }

  @Test
  fun aNewMedia3ErrorBetweenDecodeAndCompositionReleasesTheOverlayImmediately() {
    for (draws in 0..1) {
      val fixture = TransitionFixture()
      val player = object : SimpleBasePlayer(Looper.getMainLooper()) {
        private var frame = false
        private var failure: PlaybackException? = null
        override fun getState(): State = State.Builder()
          .setPlaylist(listOf(MediaItemData.Builder("sample").build()))
          .setPlaybackState(if (failure == null) Player.STATE_READY else Player.STATE_IDLE)
          .setPlayWhenReady(true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
          .setNewlyRenderedFirstFrame(frame)
          .setPlayerError(failure)
          .build()

        fun decode() { frame = true; invalidateState(); frame = false }
        fun fail(error: PlaybackException) { failure = error; invalidateState() }
      }
      val owner = fixture.install(player)
      try {
        player.decode()
        assertEquals(1, owner.image.pendingFrames)
        repeat(draws) { owner.image.advanceFrame() }
        assertSame(fixture.overlay, owner.image.parent)
        player.fail(frameError())
        assertNull("A new player error did not reach the handoff after $draws draws", owner.image.parent)
        assertNull(owner.image.drawable)
        owner.image.advanceFrame()
        assertEquals(0, owner.image.pendingFrames)
        assertEquals(1, owner.image.clears)
      } finally {
        owner.release()
      }
    }
  }

  @Test
  fun transitionFrameErrorsReleaseOnceWithoutLettingOldCallbacksClearAReplacement() {
    for (compositions in -1..1) {
      val fixture = TransitionFixture()
      val previous = fixture.install()
      var replacement: TransitionOwner? = null
      try {
        if (compositions >= 0) previous.listener.onRenderedFirstFrame()
        if (compositions == 1) previous.image.advanceFrame()
        previous.listener.onPlayerError(frameError())
        previous.listener.onPlayerError(frameError())
        previous.release()
        assertNull(previous.image.parent)
        assertNull(previous.image.drawable)
        assertEquals(1, fixture.imageRemovals(previous.image))
        assertEquals(1, previous.image.clears)
        assertEquals(1, fixture.removals(previous))

        val next = fixture.install().also { replacement = it }
        if (compositions >= 0) previous.image.advanceFrame()
        previous.listener.onRenderedFirstFrame()
        previous.listener.onPlayerError(frameError())
        previous.release()
        assertSame(fixture.overlay, next.image.parent)
        assertTrue(next.image.drawable != null)
        assertEquals(0, fixture.imageRemovals(next.image))
        assertEquals(0, next.image.clears)
        assertEquals(0, previous.image.pendingFrames)
        assertEquals(0, fixture.removals(next))
      } finally {
        previous.release()
        replacement?.release()
      }
    }
  }

  @Test
  fun activityDestroyReleasesTheWaitingFrameOnceAndRejectsLateCallbacks() {
    for (decoded in listOf(false, true)) {
      val fixture = TransitionFixture()
      val owner = fixture.install()
      val intent = Intent(RuntimeEnvironment.getApplication(), FullscreenPlayerActivity::class.java)
      val controller = Robolectric.buildActivity(FullscreenPlayerActivity::class.java, intent)
      val activity = controller.create().get()
      val field = FullscreenPlayerActivity::class.java.getDeclaredField("transitionFrame").apply { isAccessible = true }
      try {
        field.set(activity, owner.instance)
        if (decoded) owner.listener.onRenderedFirstFrame()
        controller.destroy()
        assertNull(field.get(activity))
        assertNull(owner.image.parent)
        assertNull(owner.image.drawable)

        if (decoded) owner.image.advanceFrame()
        owner.listener.onRenderedFirstFrame()
        owner.listener.onPlayerError(frameError())
        owner.release()
        owner.release()
        assertEquals(0, owner.image.pendingFrames)
        assertEquals(1, fixture.imageRemovals(owner.image))
        assertEquals(1, owner.image.clears)
        assertEquals(1, fixture.removals(owner))
      } finally {
        owner.release()
        if (field.get(activity) != null) controller.destroy()
      }
    }
  }

  private fun frameError() = PlaybackException("controlled frame failure", null, PlaybackException.ERROR_CODE_UNSPECIFIED)

  private class TransitionFixture(playerView: ViewGroup? = null) {
    // Media3 UI is an implementation dependency of expo-video. Exercise its actual target and overlay.
    private val context: Context = RuntimeEnvironment.getApplication()
    private val targetType = Class.forName("androidx.media3.ui.PlayerView").asSubclass(ViewGroup::class.java)
    private val target = playerView ?: targetType.getConstructor(Context::class.java).newInstance(context)
    val overlay = requireNotNull(targetType.getMethod("getOverlayFrameLayout").invoke(target) as? FrameLayout)
    private val removedImages = mutableListOf<View>()
    val added = mutableListOf<Player.Listener>()
    private val removed = mutableListOf<Player.Listener>()
    private val player = Player::class.java.cast(Proxy.newProxyInstance(Player::class.java.classLoader, arrayOf(Player::class.java)) { proxy, method, arguments ->
      when (method.name) {
        "getPlaybackState" -> Player.STATE_READY
        "getPlayWhenReady", "isPlaying" -> true
        "addListener" -> { added.add(Player.Listener::class.java.cast(arguments!![0])); null }
        "removeListener" -> { removed.add(Player.Listener::class.java.cast(arguments!![0])); null }
        "hashCode" -> System.identityHashCode(proxy)
        "equals" -> proxy === arguments?.get(0)
        "toString" -> "TransitionPlayerBoundary"
        else -> error("Unexpected player call: ${method.name}")
      }
    })
    init {
      overlay.setOnHierarchyChangeListener(object : ViewGroup.OnHierarchyChangeListener {
        override fun onChildViewAdded(parent: View, child: View) = Unit
        override fun onChildViewRemoved(parent: View, child: View) { removedImages.add(child) }
      })
    }
    fun install(player: Player = this.player): TransitionOwner {
      val image = CompositionImage(context)
      image.setImageDrawable(ColorDrawable(Color.BLUE))
      val type = Class.forName("expo.modules.video.FullscreenTransitionFrame")
      val instance = type.getDeclaredConstructor(targetType, Player::class.java, ImageView::class.java)
        .apply { isAccessible = true }.newInstance(target, player, image)
      type.getDeclaredMethod("install").apply { isAccessible = true }.invoke(instance)
      return TransitionOwner(instance, Player.Listener::class.java.cast(instance), image) {
        type.getDeclaredMethod("release").apply { isAccessible = true }.invoke(instance)
      }
    }

    fun removals(owner: TransitionOwner) = removed.count { it === owner.listener }
    fun imageRemovals(image: View) = removedImages.count { it === image }
  }

  private class TransitionOwner(val instance: Any, val listener: Player.Listener, val image: CompositionImage, val release: () -> Unit)

  private class CompositionImage(context: Context) : ImageView(context) {
    private val posted = ArrayDeque<Runnable>()
    var clears = 0
      private set
    val pendingFrames get() = posted.size
    override fun postOnAnimation(action: Runnable) { posted.addLast(action) }
    override fun setImageDrawable(drawable: Drawable?) {
      if (drawable == null) clears += 1
      super.setImageDrawable(drawable)
    }
    fun advanceFrame() {
      assertEquals("Expected one outstanding composition callback", 1, posted.size)
      posted.removeFirst().run()
    }
  }
}
