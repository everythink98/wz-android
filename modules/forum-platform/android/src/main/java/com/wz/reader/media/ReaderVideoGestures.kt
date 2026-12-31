package com.wz.reader

import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioManager
import android.os.SystemClock
import android.provider.Settings
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.FrameLayout
import android.widget.TextView
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.Util
import androidx.media3.ui.DefaultTimeBar
import androidx.media3.ui.PlayerView
import androidx.media3.ui.TimeBar
import androidx.media3.ui.R as Media3R
import com.wz.reader.platform.R
import java.util.Formatter
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.roundToLong

@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
internal class ReaderVideoGestures(private val view: PlayerView, fullscreen: Boolean) {
  private sealed interface Gesture {
    data object Idle : Gesture
    class Press(val x: Float, val y: Float, val onBar: Boolean) : Gesture
    data object Scrubbing : Gesture
    class Seeking(val x: Float, val start: Long, val duration: Long, var target: Long = start) : Gesture
    class Boost(val previous: PlaybackParameters) : Gesture
    class Adjust(val y: Float, val start: Float, val level: VideoLevel) : Gesture
  }

  private var gesture: Gesture = Gesture.Idle
  private val bar = view.findViewById<DefaultTimeBar>(Media3R.id.exo_progress)
  private val positionLabel = view.findViewById<TextView>(Media3R.id.exo_position)
  private val timeText = StringBuilder()
  private val timeFormatter = Formatter(timeText)
  private val slop = ViewConfiguration.get(view.context).scaledTouchSlop
  private val window = if (fullscreen) (view.context as? Activity)?.window else null
  private val hint = TextView(view.context).apply {
    val density = resources.displayMetrics.density
    val h = (12 * density).roundToInt()
    val v = (6 * density).roundToInt()
    setPadding(h, v, h, v)
    setTextColor(Color.WHITE)
    textSize = 14f
    typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    fontFeatureSettings = "tnum"
    background = GradientDrawable().apply { setColor(0xCC101216.toInt()); cornerRadius = 8 * density }
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    visibility = View.GONE
    view.addView(this, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
      topMargin = if (fullscreen) h * 3 else v
    })
  }

  private val taps = GestureDetector(view.context, object : GestureDetector.SimpleOnGestureListener() {
    override fun onDown(e: MotionEvent) = true
    override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
      if (view.isAttachedToWindow && view.useController) view.performClick()
      return true
    }
    override fun onDoubleTap(e: MotionEvent) = true
    override fun onDoubleTapEvent(e: MotionEvent): Boolean {
      if (e.actionMasked == MotionEvent.ACTION_UP) {
        val player = view.player ?: return false
        Util.handlePlayPauseButtonAction(player, false)
        if (player.playWhenReady) view.hideController() else view.showController()
      }
      return true
    }
    override fun onLongPress(e: MotionEvent) {
      val player = view.player ?: return
      if (gesture !is Gesture.Press || !player.isPlaying ||
        !player.isCommandAvailable(Player.COMMAND_SET_SPEED_AND_PITCH) || player.playbackParameters.speed >= 2f) return
      gesture = Gesture.Boost(player.playbackParameters)
      view.parent?.requestDisallowInterceptTouchEvent(true)
      player.setPlaybackSpeed(2f)
      show(view.context.getString(R.string.wz_holding_speed))
    }
  })

  init {
    bar.setOnTouchListener { _, event -> touch(event, onBar = true) }
    bar.addListener(object : TimeBar.OnScrubListener {
      override fun onScrubStart(timeBar: TimeBar, position: Long) = preview(position)
      override fun onScrubMove(timeBar: TimeBar, position: Long) = preview(position)
      override fun onScrubStop(timeBar: TimeBar, position: Long, canceled: Boolean) {
        hint.visibility = View.GONE
        if (canceled) {
          // Media3 leaves the scrub position on screen until its next progress tick.
          positionLabel.text = formatTime(view.player?.contentPosition ?: 0L)
          bar.requestLayout()
        }
      }
    })
  }

  fun onPictureTouch(event: MotionEvent) = touch(event, onBar = false)

  private fun touch(event: MotionEvent, onBar: Boolean): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        if (onBar || gesture !== Gesture.Idle) cancel()
        gesture = Gesture.Press(event.x, event.y, onBar)
        if (!onBar) taps.onTouchEvent(event)
      }
      MotionEvent.ACTION_MOVE -> {
        val press = gesture as? Gesture.Press
        if (press != null) {
          val dx = abs(event.x - press.x)
          val dy = abs(event.y - press.y)
          if (maxOf(dx, dy) <= slop) return true
          cancelTaps()
          val player = view.player
          gesture = when {
            dy >= dx -> if (onBar || window == null) Gesture.Idle else {
              val level = fullscreenLevel(window, press.x < view.width / 2f)
              if (level == null) Gesture.Idle else Gesture.Adjust(press.y, level.read(), level)
            }
            player == null || !canSeek(player) -> Gesture.Idle
            onBar -> startBar(press, event)
            else -> Gesture.Seeking(press.x, player.currentPosition, player.duration)
          }
          if (gesture !== Gesture.Idle) view.parent?.requestDisallowInterceptTouchEvent(true)
        }
        when (val active = gesture) {
          Gesture.Scrubbing -> bar.onTouchEvent(event)
          is Gesture.Seeking -> {
            // Small clips span the width. Cap long clips for fine adjustments, leaving the bar for large jumps.
            val delta = (event.x - active.x) / view.width.coerceAtLeast(1) * minOf(active.duration, 90_000L)
            active.target = (active.start + delta.roundToLong()).coerceIn(0, active.duration)
            preview(active.target)
          }
          is Gesture.Adjust -> {
            val delta = (active.y - event.y) / view.height.coerceAtLeast(1)
            show(active.level.set((active.start + delta).coerceIn(0f, 1f)))
          }
          else -> Unit
        }
      }
      MotionEvent.ACTION_UP -> {
        when (val active = gesture) {
          is Gesture.Press -> if (active.onBar) {
            if (startBar(active, event) === Gesture.Scrubbing) bar.onTouchEvent(event)
          } else taps.onTouchEvent(event)
          Gesture.Scrubbing -> bar.onTouchEvent(event)
          is Gesture.Seeking -> view.player?.takeIf(::canSeek)?.seekTo(active.target)
          is Gesture.Boost -> cancelTaps()
          else -> Unit
        }
        finish()
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> cancel()
    }
    return true
  }

  private fun canSeek(player: Player) = bar.isEnabled && player.duration > 0 &&
    player.isCommandAvailable(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)

  // DefaultTimeBar takes exclusive ownership on DOWN. Delay that until a tap or horizontal drag is confirmed.
  private fun startBar(press: Gesture.Press, event: MotionEvent): Gesture {
    val down = MotionEvent.obtain(event.downTime, event.eventTime, MotionEvent.ACTION_DOWN, press.x, press.y, 0)
    return try {
      if (bar.onTouchEvent(down)) Gesture.Scrubbing else Gesture.Idle
    } finally { down.recycle() }
  }

  fun cancel() {
    cancelTaps()
    if (gesture === Gesture.Scrubbing) sendCancel(bar::onTouchEvent)
    finish()
  }

  private fun cancelTaps() = sendCancel(taps::onTouchEvent)

  private fun sendCancel(dispatch: (MotionEvent) -> Boolean) {
    val time = SystemClock.uptimeMillis()
    val event = MotionEvent.obtain(time, time, MotionEvent.ACTION_CANCEL, 0f, 0f, 0)
    try { dispatch(event) } finally { event.recycle() }
  }

  private fun finish() {
    val active = gesture
    gesture = Gesture.Idle
    if (active is Gesture.Boost && view.player?.playbackParameters?.speed == 2f) {
      view.player?.playbackParameters = active.previous
    }
    if (active !== Gesture.Idle) view.parent?.requestDisallowInterceptTouchEvent(false)
    hint.visibility = View.GONE
  }

  private fun formatTime(ms: Long) = Util.getStringForTime(timeText, timeFormatter, ms)

  private fun preview(position: Long) {
    val duration = view.player?.duration ?: return
    show(formatTime(position) + " / " + formatTime(duration))
  }

  private fun show(text: String) {
    if (hint.text != text) hint.text = text
    hint.visibility = View.VISIBLE
  }
}

private class VideoLevel(val read: () -> Float, val set: (Float) -> String)

private fun fullscreenLevel(window: android.view.Window, brightness: Boolean): VideoLevel? {
  val context = window.context
  if (brightness) {
    return VideoLevel(read = {
      window.attributes.screenBrightness.takeIf { it >= 0 } ?:
        Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128) / 255f
    }, set = { value ->
      val level = value.coerceAtLeast(0.01f)
      window.attributes = window.attributes.apply { screenBrightness = level }
      context.getString(R.string.wz_brightness, (level * 100).roundToInt())
    })
  }
  val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return null
  val stream = AudioManager.STREAM_MUSIC
  val max = audio.getStreamMaxVolume(stream)
  if (audio.isVolumeFixed || max <= 0) return null
  return VideoLevel(read = { audio.getStreamVolume(stream).toFloat() / max }, set = { value ->
    val level = (value * max).roundToInt()
    if (audio.getStreamVolume(stream) != level) {
      try { audio.setStreamVolume(stream, level, 0) } catch (_: SecurityException) { /* Device policy owns volume. */ }
    }
    context.getString(R.string.wz_volume, (audio.getStreamVolume(stream) * 100f / max).roundToInt())
  })
}
