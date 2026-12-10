package com.wz.reader

import android.content.Context
import android.graphics.Paint
import android.graphics.Typeface
import android.text.Layout
import android.text.PrecomputedText
import android.text.SpannableString
import android.text.Spanned
import android.text.SpannedString
import android.text.StaticLayout
import android.text.TextDirectionHeuristics
import android.text.TextPaint
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LineHeightSpan
import android.text.style.StrikethroughSpan
import android.text.style.TypefaceSpan
import android.text.style.UnderlineSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.TextView
import com.facebook.react.views.text.ReactTypefaceUtils
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.sharedobjects.SharedObject
import expo.modules.kotlin.views.ExpoView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import kotlin.math.ceil
import kotlin.math.floor

class ForumTerminalTextModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ForumTerminalText")
    Function("configurationKey") { requireNotNull(appContext.reactContext).resources.configuration.hashCode() }
    Class("Document", TerminalDocument::class) {
      Constructor { text: String, styles: String, fontSize: Float, lineHeight: Float ->
        measureTerminalText(requireNotNull(appContext.reactContext), text, styles, fontSize, lineHeight)
      }
      Property("width") { doc: TerminalDocument -> doc.width }
      Property("height") { doc: TerminalDocument -> doc.height }
    }
    Class("Report", TerminalReportPresentation::class) {
      Constructor { TerminalReportPresentation() }
      Property("copyText") { report: TerminalReportPresentation -> report.visible?.document?.text?.toString() }
      AsyncFunction("choose") { report: TerminalReportPresentation, tabId: String, time: Double, document: TerminalDocument?, promise: Promise ->
        report.choose(tabId, time.toLong(), document) { promise.resolve(it) }
      }.runOnQueue(Queues.MAIN)
    }
    AsyncFunction("prepareAsync") Coroutine { text: String, styles: String, fontSize: Float, lineHeight: Float ->
      withContext(Dispatchers.Default) {
        measureTerminalText(requireNotNull(appContext.reactContext), text, styles, fontSize, lineHeight)
      }
    }
    View(ForumTerminalTextView::class) {
      Prop("document") { view: ForumTerminalTextView, value: TerminalDocument? -> view.boundDocument = value }
      Prop("report") { view: ForumTerminalTextView, value: TerminalReportPresentation? -> view.report = value }
      Prop("tabId") { view: ForumTerminalTextView, value: String? -> view.boundTab = value }
      Prop("selectable") { view: ForumTerminalTextView, value: Boolean -> view.setSelectable(value) }
      OnViewDidUpdateProps { view: ForumTerminalTextView -> view.sync() }
    }
    View(ForumTerminalReportHeader::class) {
      Name("ReportHeader")
      Prop("tabId") { view: ForumTerminalReportHeader, value: String? -> view.boundTab = value }
      Prop("report") { view: ForumTerminalReportHeader, value: TerminalReportPresentation? -> view.report = value }
      Prop("palette") { view: ForumTerminalReportHeader, value: List<Int> -> view.palette = value }
      OnViewDidUpdateProps { view: ForumTerminalReportHeader -> view.sync() }
    }
  }
}

// TextViews share the immutable text and dimensions. Each view owns its selection spans.
internal class TerminalDocument(
  val text: SpannedString,
  val fontSizePx: Float,
  val face: Typeface?,
  val width: Double,
  val height: Double
) : SharedObject()

private class TerminalLineHeight(private val height: Int) : LineHeightSpan {
  override fun chooseHeight(text: CharSequence, start: Int, end: Int, spanStart: Int, top: Int, fm: Paint.FontMetricsInt) {
    val leading = height - (fm.descent - fm.ascent)
    fm.ascent -= ceil(leading / 2.0).toInt()
    fm.descent += floor(leading / 2.0).toInt()
    if (start == 0) fm.top = fm.ascent
    if (end == text.length) fm.bottom = fm.descent
  }
}

internal fun measureTerminalText(context: Context, source: String, styles: String, fontSize: Float, lineHeight: Float): TerminalDocument {
  val metrics = context.resources.displayMetrics
  val config = context.resources.configuration
  fun pixels(sp: Float) = ceil(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp, metrics)).toInt()
  val adjustment = ReactTypefaceUtils.getFontWeightAdjustment(context)
  val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    density = metrics.density
    textSize = pixels(fontSize).toFloat()
    typeface = ReactTypefaceUtils.applyFontWeightAdjustment(Typeface.MONOSPACE, adjustment)
    textLocales = config.locales
    isSubpixelText = true
    isLinearText = true
  }
  val styled = SpannableString(source)
  val ranges = JSONArray(styles)
  for (i in 0 until ranges.length()) {
    val range = ranges.getJSONObject(i)
    val start = range.getInt("start")
    val end = range.getInt("end")
    if (start !in 0 until end || end > source.length) continue
    fun apply(span: Any) = styled.setSpan(span, start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    if (!range.isNull("color")) apply(ForegroundColorSpan(range.getInt("color")))
    if (!range.isNull("background")) apply(BackgroundColorSpan(range.getInt("background")))
    if (range.has("weight") || range.has("italic")) {
      val face = Typeface.create(Typeface.MONOSPACE, range.optInt("weight", 400), range.optBoolean("italic"))
      apply(TypefaceSpan(ReactTypefaceUtils.applyFontWeightAdjustment(face, adjustment) ?: face))
    }
    val decoration = range.optString("decoration")
    if ("underline" in decoration) apply(UnderlineSpan())
    if ("line-through" in decoration) apply(StrikethroughSpan())
  }
  if (source.isNotEmpty()) styled.setSpan(TerminalLineHeight(pixels(lineHeight)), 0, source.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)
  val direction = if (config.layoutDirection == View.LAYOUT_DIRECTION_RTL) TextDirectionHeuristics.FIRSTSTRONG_RTL else TextDirectionHeuristics.FIRSTSTRONG_LTR
  val params = PrecomputedText.Params.Builder(paint)
    .setTextDirection(direction).setBreakStrategy(Layout.BREAK_STRATEGY_HIGH_QUALITY)
    .setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE).build()
  val text = SpannedString(styled)
  val measured = PrecomputedText.create(text, params)
  val width = ceil(Layout.getDesiredWidth(measured, paint)).toInt().coerceAtLeast(1)
  val layout = StaticLayout.Builder.obtain(measured, 0, measured.length, paint, width)
    .setTextDirection(direction).setBreakStrategy(params.breakStrategy)
    .setHyphenationFrequency(params.hyphenationFrequency).setUseLineSpacingFromFallbacks(true)
    .setIncludePad(true).build()
  return TerminalDocument(text, paint.textSize, paint.typeface, width / metrics.density.toDouble(), layout.height / metrics.density.toDouble())
}

internal class ForumTerminalTextView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true
  var report: TerminalReportPresentation? = null
  var boundTab: String? = null
  var boundDocument: TerminalDocument? = null
  private var owner: TerminalReportPresentation? = null
  private var shown: TerminalDocument? = null
  private var sizeOverride: TerminalDocument? = null
  private val body = TextView(context).apply {
    setPadding(0, 0, 0, 0)
    gravity = Gravity.TOP or Gravity.START
    setTextColor(0xffd1d5db.toInt())
    paint.isSubpixelText = true
    paint.isLinearText = true
    breakStrategy = Layout.BREAK_STRATEGY_HIGH_QUALITY
    hyphenationFrequency = Layout.HYPHENATION_FREQUENCY_NONE
  }
  init {
    addView(body, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  fun setSelectable(value: Boolean) {
    if (body.isTextSelectable != value) body.setTextIsSelectable(value)
  }

  fun sync() {
    if (owner !== report) {
      owner?.detach(this)
      owner = report
    }
    val current = owner
    if (current != null && isAttachedToWindow) current.attach(this) else present(boundDocument)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    sync()
  }

  override fun onDetachedFromWindow() {
    owner?.detach(this)
    super.onDetachedFromWindow()
  }

  fun present(document: TerminalDocument?) {
    val overrideSize = document?.takeIf { it !== boundDocument }
    if (sizeOverride !== overrideSize) {
      sizeOverride = overrideSize
      shadowNodeProxy.setStyleSize(overrideSize?.width, overrideSize?.height)
    }
    if (shown === document) return
    shown = document
    if (document != null) {
      body.setTextSize(TypedValue.COMPLEX_UNIT_PX, document.fontSizePx)
      body.typeface = document.face
    }
    body.text = document?.text
  }
}
