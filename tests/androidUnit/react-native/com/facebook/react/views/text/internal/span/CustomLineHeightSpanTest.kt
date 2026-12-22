package com.facebook.react.views.text.internal.span

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.text.Layout
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.AbsoluteSizeSpan
import android.text.style.ReplacementSpan
import org.assertj.core.api.Assertions.assertThat
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CustomLineHeightSpanTest {
  @Test
  fun `plain text retains explicit tight line height`() {
    val text = SpannableStringBuilder("ordinary text wraps across several lines without an attachment")
    text.setSpan(CustomLineHeightSpan(18f), 0, text.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    val paint = TextPaint().apply { textSize = 20f }
    val layout = StaticLayout.Builder.obtain(text, 0, text.length, paint, 160).setIncludePad(false).build()
    assertThat(layout.lineCount).isGreaterThan(1)
    for (line in 0 until layout.lineCount) {
      assertThat(layout.getLineBottom(line) - layout.getLineTop(line)).isEqualTo(18)
    }
  }

  @Test
  fun `a smaller inline view after a soft wrap only reserves its own height`() {
    assertWrappedLine(firstHeight = 100)
  }

  @Test
  fun `a font sized emoji beside an inline image cannot carry height across a wrap`() {
    for (height in listOf(100, 260)) {
      assertWrappedLine(firstHeight = height, emoji = TestReplacement(18))
    }
  }

  @Test
  fun `custom replacements contribute their own height on either side of a wrap`() {
    assertWrappedLine(firstHeight = 100, first = TestReplacement(104, 100))
    assertWrappedLine(firstHeight = 100, emoji = TestReplacement(18, 48), secondAscent = 48)
  }

  private fun assertWrappedLine(
      firstHeight: Int,
      first: ReplacementSpan = TextInlineViewPlaceholderSpan(1, 104, firstHeight),
      emoji: ReplacementSpan? = null,
      secondAscent: Int = 30,
  ) {
    val marker = if (emoji == null) "" else "\uD83D\uDE00"
    val text = SpannableStringBuilder("\uFFFCfirst words last$marker\uFFFC")
    val last = text.lastIndex
    val flags = Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
    text.setSpan(first, 0, 1, flags)
    text.setSpan(AbsoluteSizeSpan(16), 1, last, flags)
    text.setSpan(CustomLineHeightSpan(26f), 1, last, flags)
    if (emoji != null) text.setSpan(emoji, last - marker.length, last, flags)
    text.setSpan(TextInlineViewPlaceholderSpan(2, 34, 30), last, last + 1, flags)
    val paint = TextPaint().apply { textSize = 16f }
    fun layoutOf(content: CharSequence) =
        StaticLayout.Builder.obtain(content, 0, content.length, paint, 200)
            .setIncludePad(false)
            .setBreakStrategy(Layout.BREAK_STRATEGY_HIGH_QUALITY)
            .setUseLineSpacingFromFallbacks(true)
            .build()

    val layout = layoutOf(text)
    assertThat(layout.lineCount).isEqualTo(2)
    assertThat(layout.getLineBaseline(0)).isGreaterThanOrEqualTo(firstHeight)
    val start = layout.getLineStart(1)
    assertThat(start).isBetween(2, last - marker.length - 1)
    val standalone = layoutOf(text.subSequence(start, text.length))
    assertThat(standalone.getLineBaseline(0)).isEqualTo(secondAscent)
    assertThat(layout.getLineBaseline(1) - layout.getLineTop(1)).isEqualTo(standalone.getLineBaseline(0))
    assertThat(layout.getLineBottom(1) - layout.getLineTop(1)).isEqualTo(standalone.height)
  }

  private class TestReplacement(private val width: Int, private val height: Int? = null) : ReplacementSpan() {
    override fun getSize(
        paint: Paint, text: CharSequence, start: Int, end: Int, fm: Paint.FontMetricsInt?
    ): Int {
      if (fm != null) {
        if (height == null) {
          // Like EmojiSpan, use the metrics of the styled font at this position.
          paint.getFontMetricsInt(fm)
        } else {
          fm.ascent = -height
          fm.top = -height
          fm.descent = 0
          fm.bottom = 0
        }
      }
      return width
    }

    override fun draw(
        canvas: Canvas, text: CharSequence, start: Int, end: Int, x: Float,
        top: Int, y: Int, bottom: Int, paint: Paint,
    ) = Unit
  }

  @Test
  fun `text after a tall inline view draws inside its own fixed height lines`() {
    for (imageHeight in listOf(60, 600)) for (fontSize in listOf(20, 28)) {
    val prefix = "前文 before "
    val suffix = " 后续文字仍然完整显示 after the image wraps onto several ordinary text lines"
    val text = SpannableStringBuilder(prefix + "\uFFFC" + suffix)
    val anchor = prefix.length
    text.setSpan(TextInlineViewPlaceholderSpan(1, 290, imageHeight), anchor, anchor + 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    for ((start, end) in listOf(0 to anchor, anchor + 1 to text.length)) {
      text.setSpan(AbsoluteSizeSpan(fontSize), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      text.setSpan(CustomLineHeightSpan(fontSize * 1.6f), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 20f; color = Color.BLACK }
    val layout = StaticLayout.Builder.obtain(text, 0, text.length, paint, 320)
      .setIncludePad(false).setBreakStrategy(Layout.BREAK_STRATEGY_HIGH_QUALITY).build()
    val bitmap = Bitmap.createBitmap(320, layout.height, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    canvas.drawColor(Color.WHITE)
    layout.draw(canvas)
    val imageLine = layout.getLineForOffset(anchor)
    assertThat(layout.getLineBottom(imageLine) - layout.getLineTop(imageLine)).isGreaterThanOrEqualTo(imageHeight)
    assertThat(layout.lineCount).isGreaterThan(imageLine + 1)
    for (line in imageLine + 1 until layout.lineCount) {
      val top = layout.getLineTop(line)
      val bottom = layout.getLineBottom(line)
      assertThat(bottom - top).describedAs("ordinary line %s height", line).isEqualTo(kotlin.math.ceil(fontSize * 1.6).toInt())
      assertThat(layout.getLineBaseline(line)).describedAs("line %s baseline", line).isBetween(top, bottom)
      var ink = 0
      for (y in top until bottom) for (x in 0 until bitmap.width) {
        if (Color.red(bitmap.getPixel(x, y)) < 128) ink++
      }
      assertThat(ink).describedAs("line %s visible text", line).isGreaterThan(0)
    }
    bitmap.recycle()
    }
  }
}
