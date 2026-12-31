package com.wz.reader

import android.content.Context
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.ui.PlayerView
import androidx.media3.ui.R as Media3R
import com.wz.reader.platform.R
import expo.modules.video.PlayerViewLayouts
import expo.modules.video.R as VideoR

fun installReaderVideoLayouts() {
  PlayerViewLayouts.current = PlayerViewLayouts(
    texture = R.layout.wz_texture_player_view,
    surface = R.layout.wz_surface_player_view,
    fullscreen = R.layout.wz_fullscreen_player_activity,
    bottomBar = R.id.wz_video_actions
  )
}

/** The controller and gestures follow the player currently bound to this surface. */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class ReaderPlayerView(context: Context, attrs: AttributeSet) : PlayerView(context, attrs) {
  private val speed = findViewById<TextView>(Media3R.id.exo_playback_speed)
  private val jumps = findViewById<LinearLayout>(R.id.wz_video_jumps)
  private val settings = findViewById<View>(Media3R.id.exo_settings)
  private val clock = findViewById<ReaderVideoClock>(R.id.wz_video_clock)
  private val buttons = listOf(
    findViewById<View>(Media3R.id.exo_play_pause), settings,
    findViewById<View>(Media3R.id.exo_subtitle), findViewById<View>(Media3R.id.exo_fullscreen)
  )
  private val fullscreen = id == VideoR.id.player_view
  private val gestures = ReaderVideoGestures(this, fullscreen)
  private val events = object : Player.Listener {
    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) = gestures.cancel()
    override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) = updateSpeed()
    override fun onPlaybackStateChanged(playbackState: Int) {
      if (playbackState == Player.STATE_IDLE || playbackState == Player.STATE_ENDED) gestures.cancel()
    }
  }

  init {
    val padding = ((if (fullscreen) 4 else 8) * resources.displayMetrics.density).toInt()
    findViewById<View>(Media3R.id.exo_play_pause).setPadding(padding, padding, padding, padding)
    // Media3's stock slide moves the time bar across the buttons of a custom bottom row.
    setControllerAnimationEnabled(false)
  }

  override fun setUseController(useController: Boolean) {
    if (!useController) gestures.cancel()
    super.setUseController(useController)
  }

  override fun setPlayer(player: Player?) {
    if (this.player === player) return
    gestures.cancel()
    this.player?.removeListener(events)
    super.setPlayer(player)
    if (isAttachedToWindow) player?.addListener(events)
    updateSpeed()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    player?.addListener(events)
    updateSpeed()
  }

  override fun onDetachedFromWindow() {
    gestures.cancel()
    player?.removeListener(events)
    super.onDetachedFromWindow()
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (!hasWindowFocus) gestures.cancel()
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!useController || player == null) return super.onTouchEvent(event)
    return gestures.onPictureTouch(event)
  }

  private fun updateSpeed() {
    val rate = player?.playbackParameters?.speed ?: 1f
    val name = context.getString(R.string.wz_playback_speed)
    val value = rate.toString().removeSuffix(".0") + "×"
    speed.text = if (rate == 1f) name else value
    speed.contentDescription = "$name $value"
  }

  private fun buttonWidth(button: View): Int {
    if (button.visibility == GONE) return 0
    val params = button.layoutParams as MarginLayoutParams
    return params.width + params.leftMargin + params.rightMargin
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // Drop shortcuts before truncating timestamps. Speed is always available under settings.
    val available = MeasureSpec.getSize(widthMeasureSpec) - buttons.sumOf(::buttonWidth) - clock.fullWidth
    val showSpeed = settings.visibility == VISIBLE && speed.layoutParams.width <= available &&
      speed.paint.measureText("1.25×") <= speed.layoutParams.width
    speed.visibility = if (showSpeed) VISIBLE else GONE
    val jumpsWidth = (0 until jumps.childCount).sumOf { buttonWidth(jumps.getChildAt(it)) }
    jumps.visibility = if (jumpsWidth <= available - buttonWidth(speed)) VISIBLE else GONE
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
  }
}

/** Hide the whole duration suffix if a long timestamp or larger font cannot fit. */
class ReaderVideoClock(context: Context, attrs: AttributeSet) : LinearLayout(context, attrs) {
  val fullWidth: Int
    get() = (0 until childCount).sumOf {
      val text = getChildAt(it) as TextView
      val label = text.text.toString().ifEmpty { "00:00" }
      kotlin.math.ceil(text.paint.measureText(label)).toInt() + text.paddingLeft + text.paddingRight
    }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val suffix = if (fullWidth <= MeasureSpec.getSize(widthMeasureSpec)) VISIBLE else GONE
    getChildAt(1).visibility = suffix
    getChildAt(2).visibility = suffix
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
  }
}
