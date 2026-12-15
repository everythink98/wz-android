package com.wz.reader

import android.content.Context
import android.graphics.Rect
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewParent
import android.view.ViewTreeObserver
import com.facebook.react.uimanager.BackgroundStyleApplicator
import com.facebook.react.uimanager.TouchTargetHelper
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.sharedobjects.SharedObject
import expo.modules.kotlin.views.ExpoView
import java.util.WeakHashMap

internal data class ReportPage(val tab: String, val document: TerminalDocument?)

private enum class SwitchStage { WaitingForFrame, Ready, Showing }
private class PendingSwitch(
  val page: ReportPage,
  val previous: ReportPage,
  val nextFrame: (Runnable) -> Unit,
  val finish: (Boolean) -> Unit
) {
  var stage = SwitchStage.WaitingForFrame
}

internal class TerminalReportPresentation : SharedObject() {
  private val headers = WeakHashMap<ForumTerminalReportHeader, Unit>()
  private val bodies = WeakHashMap<ForumTerminalTextView, Unit>()
  private var wanted: String? = null
  private var finger: String? = null
  private var lastTouch = -1L
  private var prepared: ReportPage? = null
  private var pending: PendingSwitch? = null
  private var lastSubmitted: TerminalDocument? = null
  private var previousSubmitted: TerminalDocument? = null
  @Volatile var visible: ReportPage? = null
    private set

  fun down(tab: String?) {
    finger = tab
    val request = pending ?: return
    if (tab != null && tab != request.page.tab && request.stage == SwitchStage.Showing) {
      // A new touch can arrive after recording text but before that frame reaches the swap chain.
      pending = PendingSwitch(request.page, request.previous, request.nextFrame, request.finish).apply {
        stage = SwitchStage.Ready
      }
      visible = request.previous
      prepared = request.previous
      update()
    }
  }

  fun release(tab: String?, time: Long) {
    if (tab != null && tab == finger) {
      lastTouch = time
      val request = pending
      if (request != null && request.page.tab != tab) {
        // A native tap can stop scrolling without ever reaching the Pressable.
        if (prepared === request.page) prepared = null
        wanted = prepared?.tab ?: visible?.tab
        settle(false)
      }
    }
    finger = null
    showReadyPage()
    update()
  }

  fun choose(tab: String, time: Long, document: TerminalDocument?, finish: (Boolean) -> Unit) {
    val header = headers.keys.firstOrNull { it.canCommitFrame }
    select(ReportPage(tab, document), time, header?.let { { action -> it.afterFrame(this, action) } }, finish)
  }

  internal fun select(page: ReportPage, time: Long, nextFrame: ((Runnable) -> Unit)?, finish: (Boolean) -> Unit) {
    if (time >= 0 && time < lastTouch) {
      finish(false)
      return
    }
    val current = visible
    val revisiting = pending == null && current?.document === lastSubmitted && page.document === previousSubmitted
    settle(false)
    wanted = page.tab
    if (nextFrame == null || current?.document == null || page.document == null || current.tab == page.tab) {
      if (page.document == null) {
        lastSubmitted = null
        previousSubmitted = null
      }
      prepared = page
      update()
      finish(true)
      return
    }
    val request = PendingSwitch(page, current, nextFrame, finish)
    pending = request
    val ready = Runnable {
      if (pending === request) {
        request.stage = SwitchStage.Ready
        showReadyPage()
      }
    }
    // A fully submitted round trip can reuse both pages without waiting for a fresh idle frame.
    if (revisiting) ready.run() else nextFrame(ready)
  }

  private fun showReadyPage() {
    val request = pending ?: return
    if (request.stage != SwitchStage.Ready || finger != null) return
    request.stage = SwitchStage.Showing
    prepared = request.page
    update()
    // The list can replace its semantic row once the native text frame has been submitted.
    request.nextFrame {
      if (pending === request) {
        previousSubmitted = lastSubmitted?.takeIf { it === request.previous.document }
        lastSubmitted = request.page.document
        settle(true)
      }
    }
  }

  private fun settle(accepted: Boolean) {
    val request = pending ?: return
    pending = null
    request.finish(accepted)
  }

  fun attach(header: ForumTerminalReportHeader) {
    headers[header] = Unit
    update()
  }

  fun detach(header: ForumTerminalReportHeader) {
    if (headers.remove(header) == null) return
    if (headers.isEmpty()) {
      lastSubmitted = null
      previousSubmitted = null
    }
    update()
  }

  fun attach(body: ForumTerminalTextView) {
    bodies[body] = Unit
    update()
  }

  fun detach(body: ForumTerminalTextView) {
    bodies.remove(body)
  }

  private fun update() {
    val headerTab = headers.keys.firstNotNullOfOrNull { it.boundTab }
    val target = wanted ?: headerTab ?: visible?.tab
    val matching = bodies.keys.firstOrNull { (target == null || it.boundTab == target) && it.boundDocument != null }
    val committed = headerTab ?: matching?.boundTab?.takeIf { pending == null && finger == null }
    reconcile(committed, matching?.boundDocument, bodies.isNotEmpty())
    headers.keys.forEach { it.present(visible?.tab ?: it.boundTab) }
    bodies.keys.forEach { it.present(visible?.document ?: it.boundDocument) }
  }

  internal fun reconcile(committed: String?, matchingDocument: TerminalDocument?, hasBody: Boolean) {
    val target = wanted ?: committed
    val current = visible
    if (target != null && finger == null && (wanted == null || prepared?.tab == target || current?.tab == target)) {
      val ready = prepared?.takeIf { it.tab == target }
      val document = if (matchingDocument != null && committed == target) {
        prepared = null
        matchingDocument
      } else ready?.document
      val canReuseBody = current?.document != null && document != null && hasBody
      if (committed == target || canReuseBody) {
        val next = ReportPage(target, document ?: current?.takeIf { it.tab == target }?.document)
        if (next != current) visible = next
      }
    }
  }
}

// The original Pressables own clicks and accessibility. Native drawing can already see a newer physical tap.
internal class ForumTerminalReportHeader(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  var report: TerminalReportPresentation? = null
  var boundTab: String? = null
  var palette: List<Int> = emptyList()
    set(value) {
      if (field == value) return
      field = value
      presentationDirty = true
    }
  private var owner: TerminalReportPresentation? = null
  private var displayed: String? = null
  private var recognized: String? = null
  private var attached = false
  private var presentationDirty = true
  private var applyingColors = false
  private val touchCoordinates = FloatArray(2)
  private val frameCallbacks = mutableSetOf<Runnable>()
  private val updateTabPresentation = ViewTreeObserver.OnPreDrawListener {
    // Child updates can reuse the header's display list even after Fabric repositions the labels.
    if (presentationDirty && palette.size == 2 && isShown) {
      applyingColors = true
      try {
        applyColors(this)
      } finally {
        applyingColors = false
        presentationDirty = false
      }
    }
    true
  }
  val canCommitFrame: Boolean
    get() = attached && windowVisibility == VISIBLE && isShown && isHardwareAccelerated && viewTreeObserver.isAlive
  private val detector = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
    override fun onDown(event: MotionEvent) = true
    override fun onSingleTapUp(event: MotionEvent): Boolean {
      recognized = tabAt(event)
      return false
    }
  }).apply {
    setOnDoubleTapListener(null)
    setIsLongpressEnabled(false)
  }

  private fun tabAt(event: MotionEvent): String? =
    TouchTargetHelper.findTargetPathAndCoordinatesForTouch(event.x, event.y, this, touchCoordinates)
      .firstNotNullOfOrNull { it.getView()?.getTag(com.facebook.react.R.id.view_tag_native_id) as? String }

  fun sync() {
    if (owner !== report) {
      val previous = owner
      owner = report
      previous?.release(null, -1)
      flushFrameCallbacks()
      previous?.detach(this)
    }
    if (attached) owner?.attach(this)
    presentationDirty = true
    invalidate()
  }

  fun present(tab: String?) {
    if (displayed == tab) return
    displayed = tab
    presentationDirty = true
    invalidate()
  }

  override fun requestLayout() {
    if (!applyingColors) presentationDirty = true
    super.requestLayout()
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    presentationDirty = true
  }

  override fun onViewAdded(child: View) {
    super.onViewAdded(child)
    presentationDirty = true
  }

  override fun onViewRemoved(child: View) {
    super.onViewRemoved(child)
    presentationDirty = true
  }

  override fun onDescendantInvalidated(child: View, target: View) {
    if (!applyingColors) presentationDirty = true
    super.onDescendantInvalidated(child, target)
  }

  @Deprecated("Overrides ViewGroup software invalidation hook for API compatibility")
  @Suppress("DEPRECATION")
  override fun invalidateChildInParent(location: IntArray?, dirty: Rect?): ViewParent? {
    if (!applyingColors) presentationDirty = true
    return super.invalidateChildInParent(location, dirty)
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      recognized = null
      owner?.down(tabAt(event))
    }
    detector.onTouchEvent(event)
    if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
      owner?.release(if (event.actionMasked == MotionEvent.ACTION_UP) recognized else null, event.eventTime)
    }
    return super.dispatchTouchEvent(event)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    presentationDirty = true
    viewTreeObserver.addOnPreDrawListener(updateTabPresentation)
    sync()
  }

  override fun onDetachedFromWindow() {
    attached = false
    val observer = viewTreeObserver
    if (observer.isAlive) observer.removeOnPreDrawListener(updateTabPresentation)
    owner?.release(null, -1)
    flushFrameCallbacks()
    owner?.detach(this)
    super.onDetachedFromWindow()
  }

  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    if (isVisible) {
      presentationDirty = true
    } else {
      owner?.release(null, -1)
      flushFrameCallbacks()
    }
  }

  private fun flushFrameCallbacks() {
    if (frameCallbacks.isEmpty()) return
    val observer = viewTreeObserver
    frameCallbacks.toList().forEach { callback ->
      if (observer.isAlive) observer.unregisterFrameCommitCallback(callback)
      callback.run()
    }
  }

  fun afterFrame(expectedOwner: TerminalReportPresentation, action: Runnable) {
    if (owner !== expectedOwner || !canCommitFrame) {
      action.run()
      return
    }
    val callback = object : Runnable {
      override fun run() {
        if (frameCallbacks.remove(this)) action.run()
      }
    }
    frameCallbacks.add(callback)
    viewTreeObserver.registerFrameCommitCallback(callback)
    postInvalidateOnAnimation()
  }

  private fun applyColors(view: View) {
    if (view !is ViewGroup) return
    val id = view.getTag(com.facebook.react.R.id.view_tag_native_id) as? String
    if (id == null) {
      for (i in 0 until view.childCount) applyColors(view.getChildAt(i))
      return
    }
    val active = id == displayed
    val color = palette[if (active) 0 else 1]
    if (BackgroundStyleApplicator.getBackgroundColor(view) != color) {
      BackgroundStyleApplicator.setBackgroundColor(view, color)
    }
    view.isSelected = active
    // Let React Native shape both label colors so multicolor emoji and font metrics stay intact.
    if (view.childCount == 2) {
      val normal = view.getChildAt(0)
      val overlay = view.getChildAt(1) as? ViewGroup ?: return
      val selected = overlay.getChildAt(0) ?: return
      overlay.translationX = (normal.left - overlay.left - selected.left).toFloat()
      overlay.translationY = (normal.top - overlay.top - selected.top).toFloat()
      normal.alpha = if (active) 0f else 1f
      overlay.alpha = if (active) 1f else 0f
    }
  }
}
