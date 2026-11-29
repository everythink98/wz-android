package com.wz.reader

import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.views.view.ReactViewGroup
import com.facebook.react.views.view.ReactViewManager

class RetainedTabSceneManager : ReactViewManager() {
  override fun getName() = "WzRetainedTabScene"

  @ReactProp(name = "sceneState")
  fun setSceneState(view: ReactViewGroup, state: String?) {
    val retainDrawing = state == "retained"
    val hidden = state == "hidden"
    val inactive = retainDrawing || hidden
    view.descendantFocusability = if (inactive) ViewGroup.FOCUS_BLOCK_DESCENDANTS else ViewGroup.FOCUS_BEFORE_DESCENDANTS
    if (inactive) {
      val focused = view.findFocus()
      if (focused != null && view.rootView.findFocus() === focused) {
        if (focused.onCheckIsTextEditor()) {
          // Cancel an editor's pending IME show before removing its focus.
          focused.windowToken?.let { token ->
            focused.context.getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(token, 0)
          }
        }
        focused.clearFocus()
      }
    }
    // INVISIBLE discards this scene's RenderNode and can evict all of its child display lists.
    view.alpha = if (retainDrawing) 0f else 1f
    view.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
  }
}
