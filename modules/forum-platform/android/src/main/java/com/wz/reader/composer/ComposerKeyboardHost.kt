package com.wz.reader.composer

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Insets
import android.os.Build
import android.os.CancellationSignal
import android.os.IBinder
import android.view.KeyEvent
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowInsets
import android.view.WindowInsetsAnimation
import android.view.WindowInsetsAnimationControlListener
import android.view.WindowInsetsAnimationController
import android.view.animation.LinearInterpolator
import android.view.animation.PathInterpolator
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableType
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.PixelUtil
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.uimanager.events.Event
import com.facebook.react.views.view.ReactViewGroup
import com.facebook.react.views.view.ReactViewManager
import kotlin.math.abs
import kotlin.math.roundToInt

private const val HIDDEN_EVENT = "topKeyboardHidden"
private const val INSETS_EVENT = "topImeInsets"
private const val IME_BACK_EVENT = "topImeBack"

private class ImeBackEvent(surfaceId: Int, viewTag: Int) : Event<ImeBackEvent>(surfaceId, viewTag) {
  override fun getEventName() = IME_BACK_EVENT
  override fun canCoalesce() = false
  override fun getEventData() = Arguments.createMap()
}

private class ImeInsetsEvent(
  surfaceId: Int,
  viewTag: Int,
  private val bottom: Double,
  private val keyboardBottom: Double,
  private val focusEpoch: Int,
  private val focused: Boolean,
) : Event<ImeInsetsEvent>(surfaceId, viewTag) {
  override fun getEventName() = INSETS_EVENT
  override fun getEventData() = Arguments.createMap().apply {
    putDouble("bottom", bottom)
    putDouble("keyboardBottom", keyboardBottom)
    putInt("focusEpoch", focusEpoch)
    putBoolean("focused", focused)
  }
}

private class KeyboardHiddenEvent(
  surfaceId: Int,
  viewTag: Int,
  private val requestId: Double,
  private val success: Boolean,
) : Event<KeyboardHiddenEvent>(surfaceId, viewTag) {
  override fun getEventName() = HIDDEN_EVENT
  override fun canCoalesce() = false
  override fun getEventData() = Arguments.createMap().apply {
    putDouble("requestId", requestId)
    putBoolean("success", success)
  }
}

/** Keeps IME content alive until the editor's controlled hide animation has completed. */
open class ComposerKeyboardHost(context: ThemedReactContext) : ReactViewGroup(context) {
  private enum class AutoImePhase {
    DISABLED, DISABLED_WITH_REQUEST, ENABLED, ENABLED_WITH_REQUEST
  }
  private var autoImePhase = AutoImePhase.DISABLED
  private var dismissOnDisable = false
  private val defaultDescendantFocusability = descendantFocusability
  private val hostEnabled: Boolean
    get() = autoImePhase == AutoImePhase.ENABLED || autoImePhase == AutoImePhase.ENABLED_WITH_REQUEST
  private val autoImeRequested: Boolean
    get() = autoImePhase == AutoImePhase.DISABLED_WITH_REQUEST || autoImePhase == AutoImePhase.ENABLED_WITH_REQUEST
  private var hiddenLayoutHeight = 0
  private sealed class HideCycle(val request: HideRequest?) {
    data object Idle : HideCycle(null)
    class Active(request: HideRequest) : HideCycle(request)
  }
  private var hideCycle: HideCycle = HideCycle.Idle
  private val pending: HideRequest? get() = hideCycle.request
  private sealed class BackPair(val downTime: Long?) {
    data object Idle : BackPair(null)
    class Armed(downTime: Long, val focus: View, val token: IBinder?) : BackPair(downTime)
    class Consumed(downTime: Long) : BackPair(downTime)
  }
  private var backPair: BackPair = BackPair.Idle
  var reportImeBack = false
  private var focusObserver: ViewTreeObserver? = null
  private var imeAnimating = false
  private var imeProgressBottom: Int? = null
  private var trackImeInsets = false
  private var currentImeInsets: WindowInsets? = null
  private var imeFocusEpoch = 0
  private var lastImeBottom: Int? = null
  private var lastImeOverlap: Int? = null
  private val rootPosition = IntArray(2)
  private val hostPosition = IntArray(2)
  private val focusListener = ViewTreeObserver.OnGlobalFocusChangeListener { _, focus ->
    pending?.let { if (focus !== it.focus) cancelRequest(it) }
    showAutoImeWhenReady()
  }

  private class HideRequest(
    val focus: View,
    val token: IBinder,
    val fromBack: Boolean,
  ) {
    val commands = linkedSetOf<Double>()
    val signal = CancellationSignal()
    var animator: ValueAnimator? = null
    enum class HidePath { CONTROL_PATH, FALLBACK_WAITING, FALLBACK_LAYOUT_SEEN }
    var hidePath = HidePath.CONTROL_PATH
    val fallback: Boolean get() = hidePath != HidePath.CONTROL_PATH
    val hiddenLayoutReady: Boolean get() = hidePath == HidePath.FALLBACK_LAYOUT_SEEN
    fun enterFallback() { if (!fallback) hidePath = HidePath.FALLBACK_WAITING }
    fun resetHiddenLayout() { if (hiddenLayoutReady) hidePath = HidePath.FALLBACK_WAITING }
    var drawObserver: ViewTreeObserver? = null
    var drawListener: ViewTreeObserver.OnPreDrawListener? = null
    var layoutDeadline: Runnable? = null
    sealed class CommitBinding(val observer: ViewTreeObserver?, val callback: Runnable?) {
      data object None : CommitBinding(null, null)
      class Registered(observer: ViewTreeObserver?, callback: Runnable) : CommitBinding(observer, callback)
    }
    var commitBinding: CommitBinding = CommitBinding.None
    val commitObserver: ViewTreeObserver? get() = commitBinding.observer
    val commitCallback: Runnable? get() = commitBinding.callback
  }

  fun setHostEnabled(value: Boolean) {
    val releasingFocus = if (!value && dismissOnDisable && windowAvailable()) {
      findFocus()?.takeUnless { it === this }
    } else null
    if (!value) {
      pending?.let(::cancelRequest)
      val token = windowToken
      if (releasingFocus != null && token != null) standardHide(releasingFocus, token)
      resetImeInsets()
    }
    autoImePhase = when {
      !value -> AutoImePhase.DISABLED
      autoImeRequested -> AutoImePhase.ENABLED_WITH_REQUEST
      else -> AutoImePhase.ENABLED
    }
    updateDescendantFocusability()
    if (!value) {
      if (releasingFocus != null && findFocus() === releasingFocus) releasingFocus.clearFocus()
    } else {
      syncImeInsets()
      showAutoImeWhenReady()
    }
  }

  fun setDismissOnDisable(value: Boolean) {
    dismissOnDisable = value
    updateDescendantFocusability()
  }

  private fun updateDescendantFocusability() {
    descendantFocusability = if (dismissOnDisable && !hostEnabled) FOCUS_BLOCK_DESCENDANTS else defaultDescendantFocusability
  }

  fun setAutoShowIme(value: Boolean) {
    updateAutoImeRequest(value)
    showAutoImeWhenReady()
  }

  private fun updateAutoImeRequest(value: Boolean) {
    autoImePhase = if (hostEnabled) {
      if (value) AutoImePhase.ENABLED_WITH_REQUEST else AutoImePhase.ENABLED
    } else {
      if (value) AutoImePhase.DISABLED_WITH_REQUEST else AutoImePhase.DISABLED
    }
  }

  private fun showAutoImeWhenReady() {
    if (!autoImeRequested || !windowAvailable()) return
    val focus = findFocus() as? EditText ?: return
    val token = windowToken
    post {
      if (!autoImeRequested || !windowAvailable() || windowToken != token || findFocus() !== focus) return@post
      updateAutoImeRequest(false)
      ViewCompat.getWindowInsetsController(this)?.show(WindowInsetsCompat.Type.ime())
        ?: (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(focus, 0)
    }
  }

  fun setHiddenLayoutHeight(value: Float) {
    require(value.isFinite() && value >= 0) { "hiddenLayoutHeight must be a non-negative DIP height" }
    val next = PixelUtil.toPixelFromDIP(value).roundToInt()
    if (hiddenLayoutHeight == next) return
    hiddenLayoutHeight = next
    pending?.takeIf { !it.fallback }?.let {
      clearFrameCommit(it)
      if (next == 0) cancelRequest(it) else postInvalidateOnAnimation()
    }
  }

  protected open fun registerFrameCommit(observer: ViewTreeObserver, callback: Runnable) {
    observer.registerFrameCommitCallback(callback)
  }

  fun setTrackImeInsets(value: Boolean) {
    if (trackImeInsets == value || Build.VERSION.SDK_INT < 30) return
    if (!value) resetImeInsets()
    trackImeInsets = value
    if (value) syncImeInsets()
  }

  override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
    val result = super.onApplyWindowInsets(insets)
    // The layout pass receives the animation target before the first progress frame.
    if (Build.VERSION.SDK_INT >= 30 && !imeAnimating) {
      currentImeInsets = insets
      publishImeInsets()
    }
    return result
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    if (changed) pending?.let(::clearFrameCommit)
    super.onLayout(changed, left, top, right, bottom)
    syncImeInsets()
  }

  override fun setTranslationY(value: Float) {
    if (translationY != value) pending?.let(::clearFrameCommit)
    super.setTranslationY(value)
  }

  private fun syncImeInsets() {
    if (Build.VERSION.SDK_INT < 30 || !trackImeInsets) return
    if (!imeAnimating) currentImeInsets = rootWindowInsets
    publishImeInsets()
  }

  private fun publishImeInsets() {
    if (Build.VERSION.SDK_INT < 30 || !trackImeInsets || !windowAvailable() || height <= 0) return
    val insets = currentImeInsets ?: return
    val imeType = WindowInsets.Type.ime()
    val imeBottom = if (!imeAnimating && !insets.isVisible(imeType)) 0 else insets.getInsets(imeType).bottom
    val root = rootView
    root.getLocationOnScreen(rootPosition)
    getLocationOnScreen(hostPosition)
    val alreadyAvoided = rootPosition[1] + root.height - hostPosition[1] - height
    val overlap = if (imeBottom == 0) 0 else maxOf(0, imeBottom - alreadyAvoided)
    if (lastImeOverlap == overlap && lastImeBottom == imeBottom) return
    lastImeOverlap = overlap
    lastImeBottom = imeBottom
    emitImeInsets(overlap, imeBottom)
  }

  private fun resetImeInsets(focusLost: Boolean = false) {
    if (trackImeInsets && (focusLost || (lastImeBottom ?: 0) > 0)) emitImeInsets(0, 0)
    lastImeOverlap = null
    lastImeBottom = null
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    focusObserver = viewTreeObserver.also { it.addOnGlobalFocusChangeListener(focusListener) }
    if (Build.VERSION.SDK_INT >= 30) observeImeAnimation()
    syncImeInsets()
    showAutoImeWhenReady()
  }

  override fun onDetachedFromWindow() {
    updateAutoImeRequest(false)
    pending?.let(::cancelRequest)
    resetImeInsets()
    focusObserver?.takeIf { it.isAlive }?.removeOnGlobalFocusChangeListener(focusListener)
    focusObserver = null
    if (Build.VERSION.SDK_INT >= 30) setWindowInsetsAnimationCallback(null)
    imeAnimating = false
    imeProgressBottom = null
    currentImeInsets = null
    backPair = BackPair.Idle
    super.onDetachedFromWindow()
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    imeFocusEpoch += 1
    if (hasWindowFocus) {
      syncImeInsets()
    } else {
      pending?.let(::cancelRequest)
      imeAnimating = false
      imeProgressBottom = null
      currentImeInsets = null
      resetImeInsets(focusLost = true)
    }
    if (hasWindowFocus) showAutoImeWhenReady()
  }

  override fun dispatchKeyEventPreIme(event: KeyEvent): Boolean {
    if (event.keyCode != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEventPreIme(event)
    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
      backPair = BackPair.Idle
      // A rejected control request must not trap later Back events in its fallback wait.
      pending?.takeIf { it.fallback }?.let {
        cancelRequest(it)
        return super.dispatchKeyEventPreIme(event)
      }
      val focus = findFocus()?.takeUnless { it === this }
      val running = pending?.let(::owns) == true
      if (windowAvailable() && focus != null && (running || canControlVisibleIme())) {
        val downTime = event.downTime
        val token = windowToken
        // A pair consumed during another hide must never turn into a new USER show request.
        backPair = if (running) BackPair.Consumed(downTime) else BackPair.Armed(downTime, focus, token)
      }
    }
    val pair = backPair
    if (pair.downTime != event.downTime) return super.dispatchKeyEventPreIme(event)
    if (event.action == KeyEvent.ACTION_UP) {
      val valid = !event.isCanceled && windowAvailable() &&
        (pair !is BackPair.Armed || (findFocus() === pair.focus && windowToken == pair.token))
      backPair = BackPair.Idle
      if (valid && pair is BackPair.Armed && pending == null && canControlVisibleIme()) startHide(null)
      if (valid && reportImeBack) emitImeBack()
    }
    return true
  }

  private fun windowAvailable() = hostEnabled && isAttachedToWindow && hasWindowFocus() && windowToken != null

  private fun owns(request: HideRequest) = windowAvailable() &&
    windowToken == request.token && findFocus() === request.focus && request.focus.isAttachedToWindow

  private fun canControlVisibleIme(): Boolean {
    if (Build.VERSION.SDK_INT < 30) return false
    val insets = rootWindowInsets ?: return false
    return insets.isVisible(WindowInsets.Type.ime()) && insets.getInsets(WindowInsets.Type.ime()).bottom > 0
  }

  private fun observeImeAnimation() {
    setWindowInsetsAnimationCallback(object : WindowInsetsAnimation.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
      private val running = mutableMapOf<WindowInsetsAnimation, Int>()

      override fun onPrepare(animation: WindowInsetsAnimation) {
        if (animation.typeMask and WindowInsets.Type.ime() != 0) {
          running[animation] = imeFocusEpoch
          imeAnimating = true
          pending?.resetHiddenLayout()
        }
      }

      override fun onProgress(insets: WindowInsets, runningAnimations: MutableList<WindowInsetsAnimation>): WindowInsets {
        imeAnimating = runningAnimations.any { running[it] == imeFocusEpoch }
        if (!imeAnimating && runningAnimations.any { it.typeMask and WindowInsets.Type.ime() != 0 }) return insets
        if (imeAnimating) imeProgressBottom = insets.getInsets(WindowInsets.Type.ime()).bottom
        currentImeInsets = insets
        publishImeInsets()
        return insets
      }

      override fun onEnd(animation: WindowInsetsAnimation) {
        if (animation.typeMask and WindowInsets.Type.ime() == 0) return
        if (running.remove(animation) != imeFocusEpoch) return
        imeAnimating = running.containsValue(imeFocusEpoch)
        if (!imeAnimating) imeProgressBottom = null
        syncImeInsets()
        if (pending?.fallback == true) postInvalidateOnAnimation()
      }
    })
  }

  private fun hasHiddenImeLayout(): Boolean {
    if (imeAnimating || (imeProgressBottom ?: 0) > 0) return false
    val insets = ViewCompat.getRootWindowInsets(this) ?: return false
    return !insets.isVisible(WindowInsetsCompat.Type.ime()) && insets.getInsets(WindowInsetsCompat.Type.ime()).bottom == 0
  }

  fun hideKeyboard(requestId: Double) = startHide(requestId)

  fun cancelHide(requestId: Double) {
    val request = pending ?: return
    if (!request.commands.remove(requestId)) return
    emitKeyboardHidden(requestId, false)
    if (request.commands.isEmpty() && !request.fromBack) cancelRequest(request)
  }

  private fun startHide(requestId: Double?) {
    fun reply(success: Boolean) { requestId?.let { emitKeyboardHidden(it, success) } }
    if (!windowAvailable()) { reply(false); return }
    pending?.let {
      if (owns(it)) requestId?.let(it.commands::add)
      else { cancelRequest(it); reply(false) }
      return
    }
    // Check after pending: target Insets may already say hidden while a controlled hide runs.
    if (hasHiddenImeLayout()) {
      reply(true)
      return
    }
    val focus = findFocus()?.takeUnless { it === this }
    val token = windowToken
    if (focus == null || token == null) { reply(false); return }
    val request = HideRequest(focus, token, requestId == null)
    requestId?.let(request.commands::add)
    hideCycle = HideCycle.Active(request)
    if (Build.VERSION.SDK_INT < 30 || !canControlVisibleIme() || windowInsetsController == null) {
      fallback(request)
      return
    }
    try {
      requireNotNull(windowInsetsController).controlWindowInsetsAnimation(
        WindowInsets.Type.ime(), 285, HIDE_INTERPOLATOR, request.signal,
        object : WindowInsetsAnimationControlListener {
          override fun onReady(controller: WindowInsetsAnimationController, types: Int) {
            if (pending !== request || request.fallback) { request.signal.cancel(); return }
            if (!owns(request)) { cancelRequest(request); return }
            if (types and WindowInsets.Type.ime() == 0) { fallback(request); return }
            try {
              val start = controller.currentInsets
              val hidden = controller.hiddenStateInsets
              if (start == hidden || !ValueAnimator.areAnimatorsEnabled()) {
                controller.setInsetsAndAlpha(hidden, 1f, 1f)
                finishAfterLayout(request, controller)
                return
              }
              val animator = ValueAnimator.ofFloat(0f, 1f)
              request.animator = animator
              animator.duration = 285
              animator.interpolator = LinearInterpolator()
              animator.addUpdateListener {
                if (pending !== request) return@addUpdateListener
                if (!owns(request)) { cancelRequest(request); return@addUpdateListener }
                if (!controller.isReady) return@addUpdateListener
                val raw = it.animatedValue as Float
                val fraction = HIDE_INTERPOLATOR.getInterpolation(raw)
                fun edge(from: Int, to: Int) = (from + (to - from) * fraction).roundToInt()
                try {
                  controller.setInsetsAndAlpha(Insets.of(
                    edge(start.left, hidden.left), edge(start.top, hidden.top),
                    edge(start.right, hidden.right), edge(start.bottom, hidden.bottom),
                  ), 1f, raw)
                } catch (_: RuntimeException) { fallback(request) }
              }
              animator.addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                  if (pending !== request) return
                  if (!owns(request)) { cancelRequest(request); return }
                  if (controller.isReady) {
                    finishAfterLayout(request, controller)
                  }
                }
              })
              animator.start()
            } catch (_: RuntimeException) { fallback(request) }
          }

          override fun onFinished(controller: WindowInsetsAnimationController) {
            if (pending === request && !request.fallback) complete(request, owns(request))
          }

          override fun onCancelled(controller: WindowInsetsAnimationController?) {
            if (pending === request && !request.fallback) fallback(request)
          }
        },
      )
    } catch (_: RuntimeException) { fallback(request) }
  }

  private fun finishAfterLayout(request: HideRequest, controller: WindowInsetsAnimationController) {
    if (hiddenLayoutHeight == 0) {
      try { controller.finish(false) } catch (_: RuntimeException) { fallback(request) }
      return
    }
    // FrameCommit is a hardware-renderer contract. An unsupported window uses
    // the existing system hide path, never a posted Runnable as a fake commit.
    if (!isHardwareAccelerated) { fallback(request); return }
    // Insets progress precedes Fabric's native layout. The controlled IME can
    // already be at zero while the submitted App buffer still has the old panel.
    // Wait for this panel's actual endpoint, then the buffer containing that draw.
    fun layoutReady() = imeProgressBottom == controller.hiddenStateInsets.bottom &&
      abs(height - hiddenLayoutHeight) <= 1 && abs(translationY) < 0.5f && !isLayoutRequested
    val listener = ViewTreeObserver.OnPreDrawListener {
      if (pending === request) {
        if (!owns(request)) cancelRequest(request)
        else if (!layoutReady()) clearFrameCommit(request)
        else if (controller.isReady && request.commitCallback == null) {
          val targetHeight = hiddenLayoutHeight
          val observer = viewTreeObserver
          val callback = object : Runnable {
            override fun run() {
              val committed = this
              post {
                if (pending !== request || request.commitCallback !== committed) return@post
                clearFrameCommit(request)
                if (!owns(request)) { cancelRequest(request); return@post }
                if (hiddenLayoutHeight != targetHeight || !layoutReady()) {
                  postInvalidateOnAnimation()
                  return@post
                }
                if (controller.isReady) {
                  try { controller.finish(false) } catch (_: RuntimeException) { fallback(request) }
                }
              }
            }
          }
          request.commitBinding = HideRequest.CommitBinding.Registered(observer, callback)
          try { registerFrameCommit(observer, callback) } catch (_: RuntimeException) { fallback(request) }
        }
      }
      true
    }
    request.drawListener = listener
    request.drawObserver = viewTreeObserver.also { it.addOnPreDrawListener(listener) }
    armLayoutDeadline(request) { fallback(request) }
    postInvalidateOnAnimation()
  }

  private fun armLayoutDeadline(request: HideRequest, onTimeout: () -> Unit) {
    val deadline = Runnable { if (pending === request) onTimeout() }
    request.layoutDeadline = deadline
    postDelayed(deadline, LAYOUT_ACK_TIMEOUT_MS)
  }

  private fun clearFrameCommit(request: HideRequest) {
    request.commitCallback?.let { callback ->
      if (Build.VERSION.SDK_INT >= 29) {
        request.commitObserver?.takeIf { it.isAlive }?.unregisterFrameCommitCallback(callback)
      }
      removeCallbacks(callback)
    }
    request.commitBinding = HideRequest.CommitBinding.None
  }

  private fun clearDrawWait(request: HideRequest) {
    request.layoutDeadline?.let { removeCallbacks(it) }
    request.layoutDeadline = null
    clearFrameCommit(request)
    request.drawListener?.let { listener ->
      request.drawObserver?.takeIf { it.isAlive }?.removeOnPreDrawListener(listener)
    }
    request.drawObserver = null
    request.drawListener = null
  }

  private fun stopAnimator(request: HideRequest) {
    request.animator?.let {
      // cancel() also invokes onAnimationEnd; remove it before relinquishing the old owner.
      it.removeAllUpdateListeners()
      it.removeAllListeners()
      it.cancel()
    }
    request.animator = null
  }

  private fun complete(request: HideRequest, success: Boolean) {
    if (pending !== request) return
    hideCycle = HideCycle.Idle
    stopAnimator(request)
    clearDrawWait(request)
    request.commands.forEach { emitKeyboardHidden(it, success) }
    request.commands.clear()
  }

  private fun cancelRequest(request: HideRequest) {
    if (pending !== request) return
    complete(request, false)
    request.signal.cancel()
  }

  private fun fallback(request: HideRequest) {
    if (pending !== request) return
    if (!owns(request)) { cancelRequest(request); return }
    request.enterFallback()
    stopAnimator(request)
    clearDrawWait(request)
    request.signal.cancel()
    if (!standardHide(request.focus, request.token)) { complete(request, false); return }
    if (pending !== request) return
    val listener = ViewTreeObserver.OnPreDrawListener {
      if (pending === request) {
        if (!owns(request)) cancelRequest(request)
        else if (hasHiddenImeLayout()) {
          if (request.hiddenLayoutReady) complete(request, true)
          else {
            request.hidePath = HideRequest.HidePath.FALLBACK_LAYOUT_SEEN
            postInvalidateOnAnimation()
          }
        } else request.resetHiddenLayout()
      }
      true
    }
    request.drawListener = listener
    request.drawObserver = viewTreeObserver.also { it.addOnPreDrawListener(listener) }
    armLayoutDeadline(request) { complete(request, false) }
    postInvalidateOnAnimation()
  }

  private fun standardHide(focus: View, token: IBinder): Boolean {
    if (!windowAvailable() || findFocus() !== focus || windowToken != token) return false
    return try {
      if (Build.VERSION.SDK_INT >= 30 && windowInsetsController != null) {
        windowInsetsController!!.hide(WindowInsets.Type.ime())
      } else {
        (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(token, 0)
      }
      true
    } catch (_: RuntimeException) { false }
  }

  protected open fun emitImeBack() {
    val reactContext = context as ThemedReactContext
    UIManagerHelper.getEventDispatcherForReactTag(reactContext, id)?.dispatchEvent(
      ImeBackEvent(UIManagerHelper.getSurfaceId(reactContext), id),
    )
  }

  protected open fun emitKeyboardHidden(requestId: Double, success: Boolean) {
    val reactContext = context as ThemedReactContext
    UIManagerHelper.getEventDispatcherForReactTag(reactContext, id)?.dispatchEvent(
      KeyboardHiddenEvent(UIManagerHelper.getSurfaceId(reactContext), id, requestId, success),
    )
  }

  private fun emitImeInsets(overlap: Int, imeBottom: Int) {
    dispatchImeInsets(
      PixelUtil.toDIPFromPixel(overlap.toFloat()).toDouble(),
      PixelUtil.toDIPFromPixel(imeBottom.toFloat()).toDouble(),
      imeFocusEpoch,
      windowAvailable(),
    )
  }

  protected open fun dispatchImeInsets(bottom: Double, keyboardBottom: Double, focusEpoch: Int, focused: Boolean) {
    val reactContext = context as ThemedReactContext
    UIManagerHelper.getEventDispatcherForReactTag(reactContext, id)?.dispatchEvent(
      ImeInsetsEvent(UIManagerHelper.getSurfaceId(reactContext), id, bottom, keyboardBottom, focusEpoch, focused),
    )
  }

  companion object {
    private const val LAYOUT_ACK_TIMEOUT_MS = 1_000L
    private val HIDE_INTERPOLATOR = PathInterpolator(0.2f, 0f, 0f, 1f)
  }
}

class ComposerKeyboardHostManager : ReactViewManager() {
  override fun getName() = "WzComposerKeyboardHost"
  override fun createViewInstance(context: ThemedReactContext): ReactViewGroup = ComposerKeyboardHost(context)

  @ReactProp(name = "enabled", defaultBoolean = false)
  fun setEnabled(view: ReactViewGroup, enabled: Boolean) = (view as ComposerKeyboardHost).setHostEnabled(enabled)

  @ReactProp(name = "dismissOnDisable", defaultBoolean = false)
  fun setDismissOnDisable(view: ReactViewGroup, value: Boolean) = (view as ComposerKeyboardHost).setDismissOnDisable(value)

  @ReactProp(name = "reportImeBack", defaultBoolean = false)
  fun setReportImeBack(view: ReactViewGroup, value: Boolean) {
    (view as ComposerKeyboardHost).reportImeBack = value
  }

  @ReactProp(name = "trackImeInsets", defaultBoolean = false)
  fun setTrackImeInsets(view: ReactViewGroup, value: Boolean) = (view as ComposerKeyboardHost).setTrackImeInsets(value)

  @ReactProp(name = "autoShowIme", defaultBoolean = false)
  fun setAutoShowIme(view: ReactViewGroup, value: Boolean) = (view as ComposerKeyboardHost).setAutoShowIme(value)

  @ReactProp(name = "hiddenLayoutHeight", defaultFloat = 0f)
  fun setHiddenLayoutHeight(view: ReactViewGroup, value: Float) = (view as ComposerKeyboardHost).setHiddenLayoutHeight(value)

  override fun onDropViewInstance(view: ReactViewGroup) {
    (view as ComposerKeyboardHost).setHostEnabled(false)
    super.onDropViewInstance(view)
  }

  override fun getCommandsMap(): MutableMap<String, Int> = super.getCommandsMap().apply {
    put("hideKeyboard", 1001)
    put("cancelHide", 1002)
  }

  override fun receiveCommand(view: ReactViewGroup, commandId: String, args: ReadableArray?) {
    if (commandId != "hideKeyboard" && commandId != "cancelHide") {
      super.receiveCommand(view, commandId, args)
      return
    }
    require(args != null && args.size() == 1 && args.getType(0) == ReadableType.Number) {
      "$commandId requires one numeric requestId"
    }
    val requestId = args.getDouble(0)
    require(requestId.isFinite() && requestId >= 0 && requestId <= 9007199254740991.0 && requestId % 1.0 == 0.0)
    if (commandId == "hideKeyboard") (view as ComposerKeyboardHost).hideKeyboard(requestId)
    else (view as ComposerKeyboardHost).cancelHide(requestId)
  }

  @Suppress("DEPRECATION")
  override fun receiveCommand(view: ReactViewGroup, commandId: Int, args: ReadableArray?) {
    when (commandId) {
      1001 -> receiveCommand(view, "hideKeyboard", args)
      1002 -> receiveCommand(view, "cancelHide", args)
      else -> super.receiveCommand(view, commandId, args)
    }
  }

  override fun getExportedCustomDirectEventTypeConstants(): MutableMap<String, Any> =
    (super.getExportedCustomDirectEventTypeConstants() ?: mutableMapOf()).apply {
      put(HIDDEN_EVENT, mapOf("registrationName" to "onKeyboardHidden"))
      put(INSETS_EVENT, mapOf("registrationName" to "onImeInsets"))
      put(IME_BACK_EVENT, mapOf("registrationName" to "onImeBack"))
    }
}
