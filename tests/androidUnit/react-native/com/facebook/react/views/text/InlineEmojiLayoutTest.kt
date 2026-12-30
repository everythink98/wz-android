@file:OptIn(com.facebook.react.common.annotations.UnstableReactNativeAPI::class)

package com.facebook.react.views.text

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.fonts.Font
import android.graphics.fonts.FontFamily
import android.text.Layout
import android.text.Spannable
import android.text.SpannableString
import android.text.Spanned
import android.text.TextPaint
import android.text.style.MetricAffectingSpan
import android.text.style.ReplacementSpan
import android.util.DisplayMetrics
import android.view.View
import androidx.emoji2.text.EmojiCompat
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.common.mapbuffer.MapBuffer
import com.facebook.react.common.mapbuffer.ReadableMapBuffer
import com.facebook.react.common.mapbuffer.WritableMapBuffer
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlags
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.react.uimanager.ReactStylesDiffMap
import com.facebook.react.uimanager.ReferenceStateWrapper
import com.facebook.soloader.nativeloader.NativeLoader
import com.facebook.yoga.YogaMeasureMode
import java.io.File
import org.assertj.core.api.Assertions.assertThat
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.AdditionalAnswers
import org.mockito.Mockito
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33, 35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class InlineEmojiLayoutTest {
  private val emoji = "\uD83E\uDEE9"
  private val prefix = "前面" + emoji.repeat(3) + "最后一个字"

  @After
  fun tearDown() {
    DisplayMetricsHolder.setScreenDisplayMetrics(null)
  }

  // Match EmojiCompat's square glyph advance without a downloadable emoji font.
  private class SquareEmoji : ReplacementSpan() {
    override fun getSize(
        paint: Paint, text: CharSequence, start: Int, end: Int, fm: Paint.FontMetricsInt?,
    ): Int {
      val metrics = fm ?: Paint.FontMetricsInt()
      paint.getFontMetricsInt(metrics)
      return metrics.descent - metrics.ascent
    }

    override fun draw(
        canvas: Canvas, text: CharSequence, start: Int, end: Int, x: Float,
        top: Int, y: Int, bottom: Int, paint: Paint,
    ) = Unit
  }

  private fun withEmojiCompat(block: (EmojiCompat) -> Unit) {
    DisplayMetricsHolder.setScreenDisplayMetrics(DisplayMetrics().apply {
      density = 1f
      scaledDensity = 1f
    })
    Mockito.mockStatic(ReactNativeFeatureFlags::class.java).use {
      Mockito.mockStatic(EmojiCompat::class.java).use { statics ->
        val compat = Mockito.mock(EmojiCompat::class.java)
        statics.`when`<Boolean> { EmojiCompat.isConfigured() }.thenReturn(true)
        statics.`when`<EmojiCompat> { EmojiCompat.get() }.thenReturn(compat)
        Mockito.`when`(compat.loadState).thenReturn(EmojiCompat.LOAD_STATE_SUCCEEDED)
        Mockito.doAnswer {
          val text = it.getArgument<CharSequence>(0)
          compat.process(text, 0, text.length)
        }.`when`(compat).process(Mockito.any())
        Mockito.doAnswer {
          val text = it.getArgument<CharSequence>(0)
          val start = it.getArgument<Int>(1)
          val limit = it.getArgument<Int>(2)
          require(start in 0..limit && limit <= text.length)
          if (text is Spannable) {
            var index = text.indexOf(emoji, start)
            while (index >= 0 && index + emoji.length <= limit) {
              val end = index + emoji.length
              if (text.getSpans(index, end, SquareEmoji::class.java).isEmpty()) {
                text.setSpan(SquareEmoji(), index, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
              }
              index = text.indexOf(emoji, end)
            }
          }
          text
        }.`when`(compat).process(Mockito.any(), Mockito.anyInt(), Mockito.anyInt())
        block(compat)
      }
    }
  }

  private val font by lazy {
    val file = generateSequence(File(System.getProperty("user.dir"))) { it.parentFile }
        .map { File(it, "modules/forum-platform/android/src/main/res/font/noto_sans_sc.ttf") }
        .first { it.isFile }
    val regular = Font.Builder(file).setWeight(400).setFontVariationSettings("'wght' 400").build()
    Typeface.CustomFallbackBuilder(FontFamily.Builder(regular).build())
        .setSystemFallback("sans-serif").build()
  }

  private val style = ReactTextViewManagerCallback { text ->
    text.setSpan(object : MetricAffectingSpan() {
      override fun updateMeasureState(tp: TextPaint) {
        tp.typeface = font
        tp.isSubpixelText = true
        tp.isLinearText = true
      }
      override fun updateDrawState(tp: TextPaint) = updateMeasureState(tp)
    }, 0, prefix.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
  }

  private fun attributedText(imageHeight: Double) = with(TextLayoutManager) {
    val attributes = WritableMapBuffer()
        .put(TextAttributeProps.TA_KEY_FONT_SIZE, 42.0)
        .put(TextAttributeProps.TA_KEY_LINE_HEIGHT, 67.2)
        .put(TextAttributeProps.TA_KEY_ACCESSIBILITY_ROLE, "link")
    val fragment = WritableMapBuffer()
        .put(FR_KEY_STRING, prefix)
        .put(FR_KEY_REACT_TAG, 101)
        .put(FR_KEY_TEXT_ATTRIBUTES, attributes)
    val image = WritableMapBuffer()
        .put(FR_KEY_STRING, "\uFFFC")
        .put(FR_KEY_TEXT_ATTRIBUTES, attributes)
        .put(FR_KEY_IS_ATTACHMENT, true)
        .put(FR_KEY_WIDTH, 64.0)
        .put(FR_KEY_HEIGHT, imageHeight)
    WritableMapBuffer()
        .put(AS_KEY_BASE_ATTRIBUTES, attributes)
        .put(AS_KEY_FRAGMENTS, WritableMapBuffer().put(0, fragment).put(1, image))
  }

  // Fabric exposes a read-only JNI buffer. Use the Java writer for fixtures and wrap nested maps.
  private fun MapBuffer.readable(): ReadableMapBuffer {
    val delegate = AdditionalAnswers.delegatesTo<Any>(this)
    return Mockito.mock(ReadableMapBuffer::class.java) {
      if (it.method.name == "getMapBuffer") getMapBuffer(it.getArgument(0)).readable()
      else delegate.answer(it)
    }
  }

  private fun prepare(width: Int, imageHeight: Double = 53.0): PreparedLayout {
    val paragraph = WritableMapBuffer()
        .put(TextLayoutManager.PA_KEY_TEXT_BREAK_STRATEGY, "highQuality")
        .put(TextLayoutManager.PA_KEY_HYPHENATION_FREQUENCY, "none")
        .put(TextLayoutManager.PA_KEY_INCLUDE_FONT_PADDING, false)
    return Mockito.mockStatic(NativeLoader::class.java).use {
      TextLayoutManager.createPreparedLayout(
          RuntimeEnvironment.getApplication().assets, attributedText(imageHeight).readable(), paragraph.readable(),
          width.toFloat(), YogaMeasureMode.EXACTLY, 0f, YogaMeasureMode.UNDEFINED, style)
    }
  }

  private fun mount(prepared: PreparedLayout, width: Int): ReactTextView {
    val state = Mockito.mock(ReferenceStateWrapper::class.java)
    Mockito.`when`(state.stateDataReference).thenReturn(prepared)
    val props = ReactStylesDiffMap(JavaOnlyMap())
    val manager = ReactTextViewManager()
    val view = ReactTextView(RuntimeEnvironment.getApplication())
    view.includeFontPadding = false
    view.setPadding(0, 0, 0, 0)
    view.setTextColor(Color.BLACK)
    view.setText(manager.updateState(view, props, state) as ReactTextUpdate)
    view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
        View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
    view.layout(0, 0, width, view.measuredHeight)
    return view
  }

  private fun imageLeft(prepared: PreparedLayout, width: Int): Float =
      TextLayoutManager.measurePreparedLayout(
          prepared, width.toFloat(), YogaMeasureMode.EXACTLY, 0f, YogaMeasureMode.UNDEFINED)[3]

  @Test
  fun `tall sticker is centered beside the painted text without crossing the line edges`() =
      withEmojiCompat {
        val width = 865
        val height = 228
        val prepared = prepare(width, height.toDouble())
        val top = TextLayoutManager.measurePreparedLayout(
            prepared, width.toFloat(), YogaMeasureMode.EXACTLY, 0f, YogaMeasureMode.UNDEFINED)[2]
        val layout = mount(prepared, width).layout
        assertThat(layout.lineCount).isEqualTo(1)
        assertThat(top).isGreaterThanOrEqualTo(0f)
        assertThat(top + height).isLessThanOrEqualTo(layout.height.toFloat())
        val bitmap = Bitmap.createBitmap(width, layout.height, Bitmap.Config.ARGB_8888)
        layout.draw(Canvas(bitmap))
        val ink = (0 until bitmap.height).filter { y ->
          (0 until bitmap.width).any { x -> Color.alpha(bitmap.getPixel(x, y)) > 0 }
        }
        val textCenter = (ink.first() + ink.last()) / 2f
        assertThat(kotlin.math.abs(textCenter - (top + height / 2f))).isLessThan(8f)
        bitmap.recycle()
      }

  @Test
  fun `trailing image clears the last painted character after emoji substitution`() =
      withEmojiCompat {
        val width = 865
        val prepared = prepare(width)
        val left = imageLeft(prepared, width)
        val view = mount(prepared, width)
        val layout = view.layout
        assertThat(layout.text.toString()).isEqualTo(prefix + "\uFFFC")
        assertThat((layout.text as Spanned).getSpans(0, prefix.length, SquareEmoji::class.java))
            .hasSize(3)
        val bitmap = Bitmap.createBitmap(width, layout.height, Bitmap.Config.ARGB_8888)
        layout.draw(Canvas(bitmap))
        val lastPixel = (width - 1 downTo 0).first { x ->
          (0 until bitmap.height).any { y -> Color.alpha(bitmap.getPixel(x, y)) > 0 }
        }
        assertThat(left).describedAs("image left vs last ink pixel").isGreaterThan(lastPixel.toFloat())
        assertThat(left).isEqualTo(layout.getPrimaryHorizontal(prefix.length))
        assertThat(view.reactTagForTouch(12f, 20f)).isEqualTo(101)
      }

  @Test
  fun `new emoji advances wrap the attachment and preserve link targets on layout reuse`() =
      withEmojiCompat {
        Mockito.`when`(ReactNativeFeatureFlags.enableAndroidTextMeasurementOptimizations())
            .thenReturn(true)
        // The original 420 px prefix plus 64 px fits. The substituted 444 px prefix no longer does.
        val width = 492
        val prepared = prepare(width)
        val left = imageLeft(prepared, width)
        val reused = PreparedLayout(prepared.layout, prepared.maximumNumberOfLines,
            prepared.verticalOffset, intArrayOf(202, 203), prepared.textBreakStrategy,
            prepared.justificationMode)
        val view = mount(reused, width)
        assertThat(view.layout.getLineForOffset(prefix.length)).isEqualTo(1)
        assertThat(left).isEqualTo(view.layout.getPrimaryHorizontal(prefix.length))
        assertThat(view.reactTagForTouch(12f, 20f)).isEqualTo(202)
      }

  @Test
  fun `font arriving between measurement and mount cannot move inline text or disable ordinary emoji`() =
      withEmojiCompat { compat ->
        val width = 865
        Mockito.`when`(compat.loadState).thenReturn(EmojiCompat.LOAD_STATE_LOADING)
        val prepared = prepare(width)
        val left = imageLeft(prepared, width)
        Mockito.`when`(compat.loadState).thenReturn(EmojiCompat.LOAD_STATE_SUCCEEDED)
        val view = mount(prepared, width)
        assertThat(left).isEqualTo(view.layout.getPrimaryHorizontal(prefix.length))
        assertThat(view.isEmojiCompatEnabled).isFalse()

        view.setText(ReactTextUpdate(SpannableString(prefix), 0, 0, Layout.BREAK_STRATEGY_HIGH_QUALITY, 0))
        assertThat((view.text as Spanned).getSpans(0, prefix.length, SquareEmoji::class.java))
            .hasSize(3)
      }
}
