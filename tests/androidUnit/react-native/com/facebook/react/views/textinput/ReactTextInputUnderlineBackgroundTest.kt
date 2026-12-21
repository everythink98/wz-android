@file:Suppress("DEPRECATION")

package com.facebook.react.views.textinput

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.Drawable
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.uimanager.BackgroundStyleApplicator
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.react.uimanager.LengthPercentage
import com.facebook.react.uimanager.LengthPercentageType
import com.facebook.react.uimanager.drawable.CompositeBackgroundDrawable
import com.facebook.react.uimanager.style.BorderRadiusProp
import com.facebook.react.uimanager.style.LogicalEdge
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class ReactTextInputUnderlineBackgroundTest {
  private lateinit var view: ReactEditText
  private val manager = ReactTextInputManager()

  @Before
  fun setUp() {
    // The shipped app uses Fabric; do not enter the legacy Catalyst local-data bridge.
    val context = object : BridgeReactContext(RuntimeEnvironment.getApplication()) {
      override fun isBridgeless() = true
    }
    DisplayMetricsHolder.setScreenDisplayMetrics(context.resources.displayMetrics)
    view = ReactEditText(context)
  }

  @After
  fun tearDown() {
    DisplayMetricsHolder.setScreenDisplayMetrics(null)
  }

  @Test
  fun transparentUnderlineDoesNotDrawTheNativeBackgroundAndDefaultRestoresIt() {
    val native = CountingDrawable()
    view.background = native
    view.setPadding(11, 12, 13, 14)
    view.alpha = 0.63f

    manager.setUnderlineColor(view, Color.TRANSPARENT)
    view.background?.draw(Canvas())
    assertEquals(0, native.draws)
    manager.setUnderlineColor(view, Color.TRANSPARENT)
    view.background?.draw(Canvas())
    assertEquals(0, native.draws)
    assertEquals(0.63f, view.alpha, 0f)
    assertArrayEquals(intArrayOf(11, 12, 13, 14), intArrayOf(view.paddingLeft, view.paddingTop, view.paddingRight, view.paddingBottom))

    manager.setUnderlineColor(view, null)
    assertSame(native, view.background)
    view.background?.draw(Canvas())
    assertEquals(1, native.draws)
    assertNull(native.lastColorFilter)
    assertArrayEquals(intArrayOf(11, 12, 13, 14), intArrayOf(view.paddingLeft, view.paddingTop, view.paddingRight, view.paddingBottom))
  }

  @Test
  fun styledInputKeepsItsReactFillBorderAndRadiusWithoutDrawingTheNativeLayer() {
    val native = CountingDrawable()
    view.background = native
    BackgroundStyleApplicator.setBorderRadius(view, BorderRadiusProp.BORDER_RADIUS, LengthPercentage(10f, LengthPercentageType.POINT))
    BackgroundStyleApplicator.setBackgroundColor(view, Color.CYAN)
    BackgroundStyleApplicator.setBorderWidth(view, LogicalEdge.ALL, 2f)
    BackgroundStyleApplicator.setBorderColor(view, LogicalEdge.ALL, Color.BLUE)
    val before = view.background as CompositeBackgroundDrawable
    val fill = checkNotNull(before.background)
    val border = checkNotNull(before.border)
    val borderOpacity = border.opacity
    val fillOpacity = fill.opacity

    manager.setUnderlineColor(view, Color.TRANSPARENT)
    val hidden = view.background as CompositeBackgroundDrawable
    hidden.setBounds(0, 0, 320, 90)
    hidden.draw(Canvas())
    assertEquals(0, native.draws)
    assertSame(fill, hidden.background)
    assertSame(border, hidden.border)
    assertSame(before.borderRadius, hidden.borderRadius)
    assertSame(before.borderInsets, hidden.borderInsets)
    assertEquals(fillOpacity, fill.opacity)
    assertEquals(borderOpacity, border.opacity)


    // A later style update must keep the native layer hidden without another underline prop.
    BackgroundStyleApplicator.setBackgroundColor(view, Color.GREEN)
    view.background?.draw(Canvas())
    assertEquals(0, native.draws)
    manager.setUnderlineColor(view, Color.RED)
    val restored = view.background as CompositeBackgroundDrawable
    restored.draw(Canvas())
    assertEquals(1, native.draws)
    assertSame(native, restored.getDrawable(0))
    assertSame(fill, restored.background)
    assertSame(border, restored.border)
    assertEquals(Color.GREEN, BackgroundStyleApplicator.getBackgroundColor(view))
  }

  @Test
  fun stylesAddedWhileHiddenPreserveTheNativeLayerForLaterSemitransparentTint() {
    val native = CountingDrawable()
    view.background = native
    manager.setUnderlineColor(view, Color.TRANSPARENT)
    BackgroundStyleApplicator.setBackgroundColor(view, Color.CYAN)
    view.background?.draw(Canvas())
    assertEquals(0, native.draws)
    manager.setUnderlineColor(view, 0x4088AAFF)
    view.background?.draw(Canvas())
    assertEquals(1, native.draws)
    assertNotNull(native.lastColorFilter)
    assertEquals(Color.CYAN, BackgroundStyleApplicator.getBackgroundColor(view))
  }

  @Test
  fun aNewNativeBackgroundReplacesTheSavedOldOneWhileTheUnderlineIsHidden() {
    val old = CountingDrawable()
    view.background = old
    manager.setUnderlineColor(view, Color.TRANSPARENT)
    val replacement = CountingDrawable()
    view.background = replacement
    manager.setUnderlineColor(view, Color.TRANSPARENT)
    view.background?.draw(Canvas())
    assertEquals(0, old.draws)
    assertEquals(0, replacement.draws)
    manager.setUnderlineColor(view, null)
    assertSame(replacement, view.background)
    view.background?.draw(Canvas())
    assertEquals(0, old.draws)
    assertEquals(1, replacement.draws)
  }

  @Test
  fun inputsWithoutANativeBackgroundKeepTheirStyledFill() {
    view.background = null
    BackgroundStyleApplicator.setBackgroundColor(view, Color.CYAN)
    val composite = view.background as CompositeBackgroundDrawable
    val fill = composite.background
    val fillOpacity = fill?.opacity
    manager.setUnderlineColor(view, Color.TRANSPARENT)
    manager.setUnderlineColor(view, null)
    assertSame(composite, view.background)
    assertSame(fill, composite.background)
    assertEquals(fillOpacity, composite.background?.opacity)
    assertEquals(Color.CYAN, BackgroundStyleApplicator.getBackgroundColor(view))
  }

  private class CountingDrawable : Drawable() {
    var draws = 0
    var lastColorFilter: ColorFilter? = null
    override fun draw(canvas: Canvas) { draws += 1 }
    override fun setAlpha(alpha: Int) = Unit
    override fun setColorFilter(colorFilter: ColorFilter?) { lastColorFilter = colorFilter }
    override fun getOpacity() = PixelFormat.OPAQUE
    override fun getPadding(padding: Rect): Boolean {
      padding.set(2, 3, 4, 5)
      return true
    }
  }
}
