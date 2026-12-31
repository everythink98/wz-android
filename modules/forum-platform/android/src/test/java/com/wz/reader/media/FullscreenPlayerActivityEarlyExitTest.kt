package com.wz.reader

import android.app.Application
import android.app.Activity
import android.app.PictureInPictureParams
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.os.Looper
import android.view.LayoutInflater
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.VideoSize
import androidx.media3.ui.PlayerView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import expo.modules.video.FullscreenPlayerActivity
import expo.modules.video.PlayerViewLayouts
import expo.modules.video.VideoView
import expo.modules.video.listeners.VideoManagerListener
import expo.modules.video.managers.VideoManager
import expo.modules.video.player.VideoPlayer
import expo.modules.video.records.ButtonOptions
import java.lang.ref.WeakReference
import java.time.Duration
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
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
  @Before
  fun registerNativePackage() {
    ForumPlatformPackage()
  }

  @Test
  fun inlineControlsFollowButtonOptionsOnBothVideoSurfaces() {
    for (texture in listOf(false, true)) {
      val host = Robolectric.buildActivity(Activity::class.java).setup().get()
      withVideoView(host, useTextureView = texture) { view, _ ->
        val player = view.playerView
        assertTrue(if (texture) player.videoSurfaceView is TextureView else player.videoSurfaceView is SurfaceView)
        val controls = requireNotNull(player.findViewById<View>(com.wz.reader.platform.R.id.wz_video_actions))
        val progress = requireNotNull(player.findViewById<View>(androidx.media3.ui.R.id.exo_progress))
        for (visible in listOf(false, true)) {
          view.buttonOptions = ButtonOptions(showBottomBar = visible)
          val expected = if (visible) View.VISIBLE else View.GONE
          assertEquals(expected, controls.visibility)
          assertEquals(expected, progress.visibility)
        }
      }
    }
  }

  @Test
  fun fullscreenShowsTheNativeBufferingSpinnerOnlyWhileTryingToPlay() {
    val context = RuntimeEnvironment.getApplication()
    val screen = LayoutInflater.from(context)
      .inflate(PlayerViewLayouts.current.fullscreen, null)
    val target = screen.findViewById<PlayerView>(expo.modules.video.R.id.player_view)
    val spinner = requireNotNull(target.findViewById<View>(androidx.media3.ui.R.id.exo_buffering))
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
    target.player = player
    try {
      assertEquals(View.VISIBLE, spinner.visibility)
      player.update(Player.STATE_BUFFERING, false)
      assertEquals(View.GONE, spinner.visibility)
      player.update(Player.STATE_READY, true)
      assertEquals(View.GONE, spinner.visibility)
    } finally {
      target.player = null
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
      val inline = view.playerView
      val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.BLUE) }
      // A previous paused return can still be covering the inline texture.
      val image = showPreview(inline, bitmap)
      view.shouldHideSurfaceView = false
      assertTrue(image.isAttachedToWindow)
      view.enterFullscreen()
      val intent = requireNotNull(shadowOf(host).nextStartedActivity)
      if (hideBeforeClaim) view.shouldHideSurfaceView = true
      root.removeView(view)
      assertNull("The inline owner must have released its frame on detach", image.drawable)

      val controller = Robolectric.buildActivity(FullscreenPlayerActivity::class.java, intent)
      var fullscreenImage: ImageView? = null
      try {
        val activity = controller.create().get()
        assertFalse(activity.isFinishing)
        val target = activity.findViewById<PlayerView>(expo.modules.video.R.id.player_view)
        val overlay = overlayOf(target)
        if (hideBeforeClaim) {
          assertEquals("Fullscreen must not resurrect a hidden source", 0, overlay.childCount)
        } else {
          assertEquals("The new Activity lost the frame already displayed at launch", 1, overlay.childCount)
          fullscreenImage = overlay.getChildAt(0) as ImageView
          val displayed = fullscreenImage.drawable as BitmapDrawable
          assertTrue(bitmap.sameAs(displayed.bitmap))
        }
      } finally {
        controller.destroy()
      }
      assertNull(fullscreenImage?.parent)
      assertNull(fullscreenImage?.drawable)
    }
  }

  @Test
  fun losingTheFullscreenTextureDuringScaledReadbackStillRestoresTheInlinePlayer() {
    val controller = Robolectric.buildActivity(Activity::class.java).setup()
    val host = controller.get()
    val inline = host.layoutInflater.inflate(PlayerViewLayouts.current.texture, null) as PlayerView
    val fullscreen = host.layoutInflater.inflate(PlayerViewLayouts.current.fullscreen, null)
      .findViewById<PlayerView>(expo.modules.video.R.id.player_view)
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
      (inline.videoSurfaceView as TextureView).layout(0, 0, 160, 90)
      lost.layout(0, 0, 320, 180)
      fullscreen.player = video
      playerViewClass.getDeclaredField("surfaceView").apply { isAccessible = true }.set(fullscreen, lost)
      handoff.getMethod("restoreInlinePlayerFrom", playerViewClass, playerViewClass, Player::class.java)
        .invoke(null, inline, fullscreen, video)
      assertEquals(1, attempts)
      assertSame(video, inline.player)
      assertNull(fullscreen.player)
    } finally {
      inline.player = null
      fullscreen.player = null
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
        val inline = view.playerView
        val previousImage = showPreview(inline, Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888))
        view.shouldHideSurfaceView = false
        view.enterFullscreen()

        val next = MediaItem.fromUri("file:///second.mp4")
        engine.setMediaItem(next)
        assertEquals(next, engine.currentMediaItem)
        assertFalse(view.shouldHideSurfaceView)
        assertTrue("The stale overlay must still be readable", previousImage.drawable != null)
        val controller = Robolectric.buildActivity(FullscreenPlayerActivity::class.java, shadowOf(host).nextStartedActivity)
        try {
          val activity = controller.create().get()
          assertFalse(activity.isFinishing)
          val target = activity.findViewById<PlayerView>(expo.modules.video.R.id.player_view)
          assertEquals("A changed item must not read back the previous overlay", 0, overlayOf(target).childCount)
        } finally {
          controller.destroy()
          clearPreview(inline)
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

  private fun assertEarlyExit(intent: Intent) {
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
  fun missingTokenFinishesAndDestroysWithoutInitializedView() {
    val intent = Intent(RuntimeEnvironment.getApplication(), FullscreenPlayerActivity::class.java)
    assertEarlyExit(intent)
  }

  @Test
  fun unclaimedTokenFinishesAndDestroysWithoutInitializedView() {
    val intent = Intent(RuntimeEnvironment.getApplication(), FullscreenPlayerActivity::class.java)
      .putExtra(VideoManager.INTENT_FULLSCREEN_HANDOFF_KEY, UUID.randomUUID().toString())
    assertEarlyExit(intent)
  }

  // Handoff extensions are internal to expo-video.
  private val playerViewClass = PlayerView::class.java
  private val handoff = Class.forName("expo.modules.video.FullscreenPlayerActivityKt")

  private fun overlayOf(target: PlayerView) = requireNotNull(target.overlayFrameLayout)

  private fun showPreview(target: PlayerView, bitmap: Bitmap, player: Player? = null): ImageView {
    handoff.getMethod("showHandoffFrame", playerViewClass, Player::class.java, Bitmap::class.java)
      .invoke(null, target, player, bitmap)
    val overlay = overlayOf(target)
    assertEquals(1, overlay.childCount)
    return overlay.getChildAt(0) as ImageView
  }

  private fun clearPreview(target: PlayerView) {
    handoff.getMethod("clearVideoHandoffFrame", playerViewClass).invoke(null, target)
  }

  private class FramePlayer : SimpleBasePlayer(Looper.getMainLooper()) {
    private var frame = false
    private var failure: PlaybackException? = null
    val listeners = mutableSetOf<Player.Listener>()
    val observed = object : Player by this {
      override fun addListener(listener: Player.Listener) {
        listeners.add(listener)
        this@FramePlayer.addListener(listener)
      }
      override fun removeListener(listener: Player.Listener) {
        listeners.remove(listener)
        this@FramePlayer.removeListener(listener)
      }
    }

    override fun getState(): State = State.Builder()
      .setPlaylist(listOf(MediaItemData.Builder("sample").build()))
      .setPlaybackState(if (failure == null) Player.STATE_READY else Player.STATE_IDLE)
      .setPlayWhenReady(true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
      .setNewlyRenderedFirstFrame(frame)
      .setPlayerError(failure)
      .build()

    fun decode() { frame = true; invalidateState(); frame = false }
    fun fail() {
      failure = PlaybackException("decoder failure", null, PlaybackException.ERROR_CODE_UNSPECIFIED)
      invalidateState()
    }
  }

  @Test
  fun aFailedDecoderCannotRemoveItsReplacementAndOnlyTheNewFrameReleasesThePreview() {
    val controller = Robolectric.buildActivity(Activity::class.java).setup()
    val host = controller.get()
    val target = host.layoutInflater.inflate(PlayerViewLayouts.current.texture, null) as PlayerView
    host.setContentView(target)
    val main = shadowOf(Looper.getMainLooper())
    val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
    val old = FramePlayer()
    val current = FramePlayer()
    try {
      val failed = showPreview(target, bitmap, old.observed)
      old.decode()
      assertTrue("a decoded frame is not yet visible", failed.parent != null)
      old.fail()
      assertNull(failed.parent)
      assertNull(failed.drawable)
      assertTrue(old.listeners.isEmpty())

      val replacement = showPreview(target, bitmap, current.observed)
      main.idleFor(Duration.ofMillis(100))
      assertSame(overlayOf(target), replacement.parent)
      assertTrue(replacement.drawable != null)

      current.decode()
      assertTrue("wait for composition", replacement.parent != null)
      main.idleFor(Duration.ofMillis(100))
      assertNull(replacement.parent)
      assertNull(replacement.drawable)
      assertTrue(current.listeners.isEmpty())
    } finally {
      clearPreview(target)
      controller.pause().stop().destroy()
    }
  }
}
