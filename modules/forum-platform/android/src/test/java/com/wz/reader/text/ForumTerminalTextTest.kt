package com.wz.reader

import android.app.Activity
import android.app.Application
import android.graphics.Color
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.TypefaceSpan
import android.view.View
import android.widget.FrameLayout
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.uimanager.BackgroundStyleApplicator
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import java.lang.ref.WeakReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "mdpi", manifest = Config.NONE, application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ForumTerminalTextTest {
  @Test
  fun lateLayoutCannotReplaceThePanelRequestedByTheLastPhysicalTap() {
    val context = RuntimeEnvironment.getApplication()
    val basic = measureTerminalText(context, "basic", "[]", 13f, 19f)
    val ip = measureTerminalText(context, "ip quality", "[]", 13f, 19f)
    val report = TerminalReportPresentation()
    val frames = ArrayDeque<Runnable>()
    val results = mutableListOf<Boolean>()
    report.reconcile("basic", basic, true)
    report.down("ip")
    report.release("ip", 40)
    report.select(ReportPage("ip", ip), 40, frames::addLast, results::add)
    report.down("basic")
    frames.removeFirst().run()
    report.reconcile("ip", ip, true)
    assertEquals(ReportPage("basic", basic), report.visible)
    report.release("basic", 135)
    report.reconcile("ip", null, true)
    assertEquals(ReportPage("basic", basic), report.visible)
    report.select(ReportPage("ip", ip), 40, frames::addLast, results::add)
    assertEquals(listOf(false, false), results)
    report.down("ip")
    report.release("ip", 210)
    report.select(ReportPage("ip", ip), 210, frames::addLast, results::add)
    frames.removeFirst().run()
    report.reconcile("basic", null, true)
    assertEquals(ReportPage("ip", ip), report.visible)
    frames.removeFirst().run()
    assertEquals(listOf(false, false, true), results)
    report.reconcile("basic", null, true)
    assertEquals(ReportPage("ip", ip), report.visible)
  }

  @Test
  fun refreshesCommittedTextAfterAnUnhandledNativeTap() {
    val context = RuntimeEnvironment.getApplication()
    val basic = measureTerminalText(context, "basic", "[]", 13f, 19f)
    val refreshed = measureTerminalText(context, "basic", "[]", 17f, 24f)
    val report = TerminalReportPresentation()

    report.reconcile("basic", basic, true)
    report.down("ip")
    report.release("ip", 40)
    report.reconcile("basic", refreshed, true)

    assertEquals(ReportPage("basic", refreshed), report.visible)
  }

  @Test
  fun keepsAnAcknowledgedTabUntilReactCommitsDespiteAnUnhandledNativeTap() {
    val context = RuntimeEnvironment.getApplication()
    val basic = measureTerminalText(context, "basic", "[]", 13f, 19f)
    val ip = measureTerminalText(context, "ip quality", "[]", 13f, 19f)
    val report = TerminalReportPresentation()
    val results = mutableListOf<Boolean>()

    report.reconcile("basic", basic, true)
    report.select(ReportPage("ip", null), 40, null, results::add)
    assertEquals(listOf(true), results)
    assertEquals(ReportPage("basic", basic), report.visible)

    report.down("other")
    report.release("other", 80)
    report.reconcile("ip", ip, true)

    assertEquals(ReportPage("ip", ip), report.visible)
  }

  @Test
  fun reversingBeforeSubmissionRestoresThePageOnScreenAndIgnoresTheOldFrameCallback() {
    val context = RuntimeEnvironment.getApplication()
    val basic = ReportPage("basic", measureTerminalText(context, "basic", "[]", 13f, 19f))
    val ip = ReportPage("ip", measureTerminalText(context, "ip", "[]", 13f, 19f))
    val report = TerminalReportPresentation()
    val frames = ArrayDeque<Runnable>()
    val results = mutableListOf<Boolean>()
    report.reconcile(basic.tab, basic.document, true)
    report.down(ip.tab)
    report.release(ip.tab, 10)
    report.select(ip, 10, frames::addLast, results::add)
    frames.removeFirst().run()
    report.reconcile(basic.tab, basic.document, true)
    assertEquals(ip, report.visible)
    report.down(basic.tab)
    assertEquals(basic, report.visible)
    frames.removeFirst().run()
    assertTrue(results.isEmpty())
    report.release(basic.tab, 130)
    assertEquals(listOf(false), results)
    assertEquals(basic, report.visible)
  }

  @Test
  fun refreshesTheBodyDocumentWhenTheHeaderScrollsOffscreen() {
    val controller = Robolectric.buildActivity(Activity::class.java).setup().visible()
    try {
      val activity = controller.get()
      val app = terminalAppContext()
      val report = TerminalReportPresentation()
      val header = ForumTerminalReportHeader(activity, app).apply {
        this.report = report
        boundTab = "basic"
      }
      val body = ForumTerminalTextView(activity, app).apply {
        this.report = report
        boundTab = "basic"
        boundDocument = measureTerminalText(activity, "initial", "[]", 13f, 19f)
      }
      val root = FrameLayout(activity).apply {
        addView(header)
        addView(body)
      }
      activity.setContentView(root)
      report.select(ReportPage("basic", body.boundDocument), -1, null) { assertTrue(it) }
      body.boundDocument = measureTerminalText(activity, "refreshed", "[]", 15f, 22f)
      body.sync()
      assertEquals("refreshed", report.visible?.document?.text.toString())

      root.removeView(header)
      body.boundDocument = measureTerminalText(activity, "after header detached", "[]", 17f, 24f)
      body.sync()
      assertEquals(body.boundDocument, report.visible?.document)
    } finally {
      controller.pause().stop().destroy()
    }
  }

  @Test
  fun detachingTheHeaderFinishesASwitchWithoutAnotherFrame() {
    val controller = Robolectric.buildActivity(Activity::class.java).setup().visible()
    try {
      val activity = controller.get()
      val report = TerminalReportPresentation()
      val header = ForumTerminalReportHeader(activity, terminalAppContext()).apply {
        this.report = report
        boundTab = "basic"
      }
      val root = FrameLayout(activity).apply { addView(header) }
      activity.setContentView(root)
      val attachInfo = ReflectionHelpers.getField<Any>(header, "mAttachInfo")
      ReflectionHelpers.setField(attachInfo, "mHardwareAccelerated", true)
      assertTrue(header.canCommitFrame)
      val basic = measureTerminalText(activity, "basic", "[]", 13f, 19f)
      val network = measureTerminalText(activity, "network", "[]", 13f, 19f)
      report.reconcile("basic", basic, true)
      val results = mutableListOf<Boolean>()
      report.choose("network", -1, network, results::add)
      assertTrue(results.isEmpty())
      root.removeView(header)
      assertEquals(listOf(true), results)
    } finally {
      controller.pause().stop().destroy()
    }
  }

  @Test
  fun stylesReplacementTabsBeforeTheFrameWithoutRedrawingTheHeader() {
    val controller = Robolectric.buildActivity(Activity::class.java).setup().visible()
    try {
      val activity = controller.get()
      val tabStrip = FrameLayout(activity)
      val scrollContent = FrameLayout(activity).apply { addView(tabStrip) }
      val header = ForumTerminalReportHeader(activity, terminalAppContext()).apply {
        palette = listOf(Color.WHITE, Color.GRAY)
        present("basic")
        addView(scrollContent)
      }
      activity.setContentView(header)
      fun addTab(): FrameLayout = FrameLayout(activity).apply {
        setTag(com.facebook.react.R.id.view_tag_native_id, "basic")
        addView(View(activity))
        addView(FrameLayout(activity).apply { addView(View(activity)) })
        tabStrip.addView(this)
      }
      val original = addTab()
      header.viewTreeObserver.dispatchOnPreDraw()
      assertEquals(Color.WHITE, BackgroundStyleApplicator.getBackgroundColor(original))
      assertEquals(0f, original.getChildAt(0).alpha, 0f)

      tabStrip.removeView(original)
      val replacement = addTab()
      replacement.getChildAt(0).layout(8, 6, 32, 22)
      header.viewTreeObserver.dispatchOnPreDraw()
      assertEquals(Color.WHITE, BackgroundStyleApplicator.getBackgroundColor(replacement))
      assertEquals(0f, replacement.getChildAt(0).alpha, 0f)
      assertEquals(8f, replacement.getChildAt(1).translationX, 0f)
      assertEquals(6f, replacement.getChildAt(1).translationY, 0f)

      // An idle pre-draw without descendant invalidation or state changes skips redundant restyling.
      replacement.setTag(com.facebook.react.R.id.view_tag_native_id, "other")
      header.viewTreeObserver.dispatchOnPreDraw()
      assertEquals(Color.WHITE, BackgroundStyleApplicator.getBackgroundColor(replacement))

      // Changing the presented tab marks the header dirty and reapplies colors on the next pre-draw.
      header.present("network")
      header.viewTreeObserver.dispatchOnPreDraw()
      assertEquals(Color.GRAY, BackgroundStyleApplicator.getBackgroundColor(replacement))
      assertEquals(1f, replacement.getChildAt(0).alpha, 0f)
      assertEquals(8f, replacement.getChildAt(1).translationX, 0f)
    } finally {
      controller.pause().stop().destroy()
    }
  }

  @Test
  fun loadedTerminalModuleRegistersBothViewsUnderTheSameExpoName() {
    val app = terminalAppContext()
    assertEquals("ForumTerminalText", app.registry.getModuleHolder(ForumTerminalTextView::class.java)?.name)
    assertEquals("ForumTerminalText", app.registry.getModuleHolder(ForumTerminalReportHeader::class.java)?.name)
  }

  private fun terminalAppContext(): AppContext {
    val react = BridgeReactContext(RuntimeEnvironment.getApplication())
    val provider = object : ModulesProvider {
      override fun getModulesMap(): Map<Class<out Module>, String?> = mapOf(ForumTerminalTextModule::class.java to null)
    }
    return AppContext(provider, expo.modules.core.ModuleRegistry(emptyList(), emptyList()), WeakReference(react))
  }

  @Test
  fun preservesUtf16StyleRangesAndBlankLinesAtTheRequestedSize() {
    val source = "📡IP\n\n中文"
    val context = RuntimeEnvironment.getApplication()
    val styles = """[{"start":2,"end":4,"color":-65536,"background":-256,"weight":700}]"""
    val result = measureTerminalText(context, source, styles, 18f, 24f)
    assertEquals(source, result.text.toString())
    val color = result.text.getSpans(0, source.length, ForegroundColorSpan::class.java).single()
    assertEquals("IP", source.substring(result.text.getSpanStart(color), result.text.getSpanEnd(color)))
    assertEquals(Color.RED, color.foregroundColor)
    assertEquals(Color.YELLOW, result.text.getSpans(2, 4, BackgroundColorSpan::class.java).single().backgroundColor)
    assertEquals(700, result.text.getSpans(2, 4, TypefaceSpan::class.java).single().typeface!!.weight)
    assertTrue(result.width > 0)
    assertEquals(3 * 24.0, result.height, 0.0)
    assertEquals(3 * 32.0, measureTerminalText(context, source, styles, 18f, 32f).height, 0.0)
  }
}
