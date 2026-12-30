package expo.modules.forumcontentselection

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Path
import android.graphics.PointF
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.Layout
import android.text.Selection
import android.text.SpannableString
import android.text.Spanned
import android.text.method.LinkMovementMethod
import android.text.style.ClickableSpan
import android.view.ActionMode
import android.view.InputDevice
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.ScrollView
import android.widget.TextView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.soloader.OpenSourceMergedSoMapping
import com.facebook.soloader.SoLoader
import expo.modules.kotlin.ModuleHolder
import expo.modules.kotlin.viewevent.ViewEventCallback
import expo.modules.kotlin.views.ViewManagerWrapperDelegate
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

private fun Menu.copyAndSelectAllVisible() =
  (findItem(android.R.id.copy)?.isVisible == true) to (findItem(android.R.id.selectAll)?.isVisible == true)

private fun Menu?.titles(): List<String> = if (this == null) emptyList() else
  (0 until size()).map { getItem(it).title.toString() }

private fun Menu?.clickTitle(title: String): Boolean {
  if (this == null) return false
  val item = (0 until size()).map { getItem(it) }.firstOrNull { it.title.toString() == title } ?: return false
  return performIdentifierAction(item.itemId, 0)
}

private fun Layout.legacyLineBottomWithoutSpacing(line: Int): Int {
  if (line == lineCount - 1) return getLineBottom(line)
  val multiplier = spacingMultiplier
  if (multiplier == 0f) return getLineBottom(line)
  val spacedHeight = getLineDescent(line) - getLineAscent(line)
  val extra = ((spacedHeight * (multiplier - 1f) + spacingAdd) / multiplier).let {
    if (it >= 0f) (it + 0.5f).toInt() else -(-it + 0.5f).toInt()
  }
  return getLineBottom(line) - extra
}

class ForumSelectionTestActivity : Activity() {
  val startedActivitiesForTest = mutableListOf<Intent>()
  var startActivityFailureForTest: RuntimeException? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    SoLoader.init(this, OpenSourceMergedSoMapping)
    super.onCreate(savedInstanceState)
  }

  override fun startActivity(intent: Intent) {
    startedActivitiesForTest += Intent(intent)
    startActivityFailureForTest?.let { throw it }
  }
}

private fun countPixelDifferences(
  firstBitmap: Bitmap,
  secondBitmap: Bitmap,
  bounds: Rect = Rect(0, 0, firstBitmap.width, firstBitmap.height)
): Int {
  check(firstBitmap.width == secondBitmap.width && firstBitmap.height == secondBitmap.height)
  if (bounds.isEmpty) return 0
  val rowWidth = bounds.width()
  val first = IntArray(rowWidth)
  val second = IntArray(rowWidth)
  var count = 0
  for (y in bounds.top until bounds.bottom) {
    firstBitmap.getPixels(first, 0, rowWidth, bounds.left, y, rowWidth, 1)
    secondBitmap.getPixels(second, 0, rowWidth, bounds.left, y, rowWidth, 1)
    count += first.indices.count { first[it] != second[it] }
  }
  return count
}

@RunWith(AndroidJUnit4::class)
class ForumContentSelectionViewTest {
  @Test
  fun rowsPropCopiesValidFieldsAndRejectsAnInvalidTokenField() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      scenario.onActivity { activity ->
        val fixture = SurfaceFixture(activity)
        try {
          val holder = ModuleHolder(ForumContentSelectionModule(), null)
          val definition = holder.definition.viewManagerDefinitions.values.first()
          val rowsProp = ViewManagerWrapperDelegate(holder, definition).props.getValue("rows")
          fun setRows(token: Any) {
            val row = JavaOnlyMap.of(
              "documentId", "doc", "rowKey", "first", "nativeId", "native-first", "selectionToken", token
            )
            val prop = JavaOnlyMap.of("rows", JavaOnlyArray.of(row)).getDynamic("rows")
            try {
              rowsProp.set(prop, fixture.surface, fixture.surface.appContext)
            } finally {
              prop.recycle()
            }
            definition.onViewDidUpdateProps?.invoke(fixture.surface)
          }

          val token = textToken("one two", "")
          setRows(token)
          val row = fixture.surface.pendingRows.single()
          assertEquals(listOf("doc", "first", "native-first", token),
            listOf(row.documentId, row.rowKey, row.nativeId, row.selectionToken))
          setRows(81)
          assertEquals("", fixture.surface.pendingRows.single().selectionToken)
          assertNull(fixture.surface.selectionSnapshotForTest())
        } finally {
          fixture.close()
        }
      }
    }
  }

  @Test
  fun selectionActivityReportsItsOwnRevisionOncePerTransition() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val events = mutableListOf<Map<String, Any>>()
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.selectionChangeObserverForTest = { events.add(it) }
      }
      val target = holdLongPressSelection(scenario, fixture, utf16Offset = 5)
      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        assertEquals(listOf(mapOf("active" to true, "revision" to "revision-1")), events)
        fixture.surface.pendingRevision = "revision-2"
        fixture.surface.commitProps()
        fixture.surface.cancelSelection()
        assertEquals(listOf(
          mapOf("active" to true, "revision" to "revision-1"),
          mapOf("active" to false, "revision" to "revision-1")
        ), events)
        fixture.close()
      }
    }
  }

  @Test
  fun nonSelectableOpeningTextDoesNotStartSelectionOnDoubleTap() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var target: Pair<Float, Float>
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.first.text.setTextIsSelectable(false)
      }
      scenario.onActivity {
        target = fixture.pointInText(fixture.first.text, utf16Offset = 5)
        fixture.tap(target)
      }
      Thread.sleep(80L)
      scenario.onActivity { fixture.tap(target) }
      Thread.sleep(120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        assertEquals(
          Selection.getSelectionStart(fixture.first.text.text),
          Selection.getSelectionEnd(fixture.first.text.text)
        )
        assertFalse(fixture.first.text.hasSelection())
        assertFalse(fixture.surface.interactionStateForTest().active)
        fixture.close()
      }
    }
  }

  @Test
  fun handlesUseTheViewportOverlayWithoutMutatingTheirTextOwner() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()
      val target = holdLongPressSelection(scenario, fixture, utf16Offset = 5)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        val before = requireNotNull(fixture.surface.overlayHandlesForTest().first)
        val geometryBefore = fixture.geometry(fixture.first.text, 0, 1)
        fixture.translateMountedWindow(40f)
        val geometryAfter = fixture.geometry(fixture.first.text, 0, 1)
        assertEquals(geometryBefore.copy(top = geometryBefore.top + 40), geometryAfter)

        fixture.surface.onScrollChanged()
        fixture.surface.onPreDraw()
        val after = requireNotNull(fixture.surface.overlayHandlesForTest().first)
        assertEquals(before.x, after.x, 0.5f)
        assertEquals(before.y + 40f, after.y, 0.5f)

        fixture.translateMountedWindow(-fixture.surface.height * 2f)
        fixture.surface.onPreDraw()
        assertEquals(null to null, fixture.surface.overlayHandlesForTest())
        val offscreenViewport = fixture.drawViewport()
        fixture.translateMountedWindow(0f)
        fixture.surface.onPreDraw()
        val selectedTextOwner = fixture.drawView(fixture.first.text)
        val selectedMarkedRow = fixture.drawView(fixture.first.root)
        val selectedViewport = fixture.drawViewport()

        fixture.mountOnly(fixture.second)
        fixture.surface.onPreDraw()
        val recycledViewport = fixture.drawViewport()
        fixture.mountOnly(fixture.first)
        fixture.surface.onPreDraw()
        val reboundViewport = fixture.drawViewport()
        fixture.surface.cancelSelection()
        val cleanTextOwner = fixture.drawView(fixture.first.text)
        val cleanMarkedRow = fixture.drawView(fixture.first.root)
        val cleanViewport = fixture.drawViewport()
        fixture.mountOnly(fixture.second)
        fixture.surface.onPreDraw()
        val cleanRecycledViewport = fixture.drawViewport()
        try {
          assertEquals(
            0,
            fixture.changedPixelsBelowTextLine(selectedTextOwner, cleanTextOwner, fixture.first.text)
          )
          assertEquals(
            0,
            fixture.changedPixelsBelowTextLine(selectedMarkedRow, cleanMarkedRow, fixture.first.text)
          )
          assertTrue(
            fixture.changedPixelsBelowTextLine(selectedViewport, cleanViewport, fixture.first.text) > 0
          )
          assertEquals(
            0,
            fixture.changedPixelsBelowTextLine(offscreenViewport, cleanViewport, fixture.first.text)
          )
          assertEquals(0, countPixelDifferences(recycledViewport, cleanRecycledViewport))
          assertTrue(
            fixture.changedPixelsBelowTextLine(reboundViewport, cleanViewport, fixture.first.text) > 0
          )
        } finally {
          listOf(
            offscreenViewport,
            selectedTextOwner,
            selectedMarkedRow,
            selectedViewport,
            recycledViewport,
            reboundViewport,
            cleanTextOwner,
            cleanMarkedRow,
            cleanViewport,
            cleanRecycledViewport
          ).forEach { it.recycle() }
        }
        fixture.close()
      }
    }
  }

  @Test
  fun softWrappedHandleHotspotUsesGlyphBottomThroughInternalTextScroll() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var target: Pair<Float, Float>
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.first.text.apply {
          setLineSpacing(12f * resources.displayMetrics.density, 1f)
          layoutParams = FrameLayout.LayoutParams(
            (44f * resources.displayMetrics.density).roundToInt(),
            ViewGroup.LayoutParams.WRAP_CONTENT
          )
        }
      }
      scenario.onActivity {
        fixture.first.text.scrollTo(3, 5)
        target = fixture.pointInText(fixture.first.text, utf16Offset = 1)
        fixture.gestureDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, target.first, target.second, fixture.gestureDownTime)
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        val selection = requireNotNull(fixture.surface.selectionSnapshotForTest())
        val end = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val expected = fixture.expectedHandleHotspot(fixture.first.text, selection.end.utf16Offset)
        assertEquals(expected.first, end.x, 2f)
        assertEquals(expected.second, end.y, 2f)
        assertEquals(3 to 1, fixture.surface.overlayHandleHotspotQuartersForTest())
        fixture.close()
      }
    }
  }

  @Test
  fun mixedBidiRunUsesSecondaryHorizontalForBothHandleHotspots() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.configureFirstText("abc \u05D0\u05D1\u05D2 def", View.TEXT_DIRECTION_FIRST_STRONG_LTR, View.LAYOUT_DIRECTION_LTR)
      }
      val target = holdLongPressSelection(scenario, fixture, utf16Offset = 5)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        val selection = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals(4, selection.start.utf16Offset)
        assertEquals(7, selection.end.utf16Offset)
        val layout = requireNotNull(fixture.first.text.layout)
        assertEquals(Layout.DIR_LEFT_TO_RIGHT, layout.getParagraphDirection(0))
        assertTrue(layout.isRtlCharAt(selection.start.utf16Offset))
        assertTrue(
          abs(
            layout.getPrimaryHorizontal(selection.start.utf16Offset) -
              layout.getSecondaryHorizontal(selection.start.utf16Offset)
          ) > 2f
        )
        val handles = fixture.surface.overlayHandlesForTest()
        val expectedStart = fixture.expectedHandleHotspot(
          fixture.first.text,
          selection.start.utf16Offset,
          useSecondaryHorizontal = true
        )
        val expectedEnd = fixture.expectedHandleHotspot(
          fixture.first.text,
          selection.end.utf16Offset,
          useSecondaryHorizontal = true
        )
        assertEquals(expectedStart.first, requireNotNull(handles.first).x, 2f)
        assertEquals(expectedEnd.first, requireNotNull(handles.second).x, 2f)
        assertEquals(1 to 3, fixture.surface.overlayHandleHotspotQuartersForTest())
        fixture.close()
      }
    }
  }

  @Test
  fun pureRtlRunUsesPrimaryHorizontalForBothHandleHotspots() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.configureFirstText(
          "\u05D0\u05D1\u05D2 \u05D3\u05D4\u05D5",
          View.TEXT_DIRECTION_RTL,
          View.LAYOUT_DIRECTION_RTL
        )
      }
      val target = holdLongPressSelection(scenario, fixture)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        val selection = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals(0, selection.start.utf16Offset)
        assertEquals(3, selection.end.utf16Offset)
        val layout = requireNotNull(fixture.first.text.layout)
        assertEquals(Layout.DIR_RIGHT_TO_LEFT, layout.getParagraphDirection(0))
        assertTrue(layout.isRtlCharAt(selection.start.utf16Offset))
        assertTrue(layout.isRtlCharAt(selection.end.utf16Offset - 1))
        val handles = fixture.surface.overlayHandlesForTest()
        val expectedStart = fixture.expectedHandleHotspot(fixture.first.text, selection.start.utf16Offset)
        val expectedEnd = fixture.expectedHandleHotspot(fixture.first.text, selection.end.utf16Offset)
        assertEquals(expectedStart.first, requireNotNull(handles.first).x, 2f)
        assertEquals(expectedEnd.first, requireNotNull(handles.second).x, 2f)
        assertEquals(1 to 3, fixture.surface.overlayHandleHotspotQuartersForTest())
        fixture.close()
      }
    }
  }

  @Test
  fun platformLeftAndRightHandlesUseThreeQuarterAndOneQuarterHotspots() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()
      scenario.onActivity {
        val left = fixture.platformHandleGeometry(hotspotQuarter = 3)
        val right = fixture.platformHandleGeometry(hotspotQuarter = 1)
        assertEquals(left.hotspot.x, left.bounds.left + left.bounds.width() * 3f / 4f, 0.5f)
        assertEquals(right.hotspot.x, right.bounds.left + right.bounds.width() / 4f, 0.5f)
        assertEquals(left.hotspot.y, left.bounds.top.toFloat(), 0.5f)
        assertEquals(right.hotspot.y, right.bounds.top.toFloat(), 0.5f)
        fixture.close()
      }
    }
  }

  @Test
  fun wrapContentOwnerDrawsHandleBodiesBelowTheGlyphLine() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var probe: HandleBodyProbe
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.first.text.layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT
        )
        fixture.mountAdjacentRows(fixture.first, fixture.second)
      }
      val target = holdLongPressSelection(scenario, fixture)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
      }
      val selected = captureCommittedWindow(scenario)
      scenario.onActivity {
        probe = fixture.handleBodyProbe()
        fixture.surface.cancelSelection()
      }
      val clean = captureCommittedWindow(scenario)
      try {
        probe.assertBothHandlesVisible(selected, clean)
      } finally {
        selected.recycle()
        clean.recycle()
      }
      scenario.onActivity { fixture.close() }
    }
  }

  @Test
  fun handleHitTargetPreservesItsOffsetAndHapticsOnlyFollowEndpointChanges() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val hapticRequests = mutableListOf<Int>()
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.hapticFeedbackObserverForTest = hapticRequests::add
        fixture.first.text.layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT
        )
        fixture.mountAdjacentRows(fixture.first, fixture.second)
      }
      val target = holdLongPressSelection(scenario, fixture)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        assertEquals(listOf(android.view.HapticFeedbackConstants.LONG_PRESS), hapticRequests)
        hapticRequests.clear()
        val before = requireNotNull(fixture.surface.selectionSnapshotForTest())
        val end = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val grabOffset = 48f * fixture.activity.resources.displayMetrics.density - 1f
        val downTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, end.x, end.y + grabOffset, downTime)
        assertTrue(fixture.surface.interactionStateForTest().ownsGesture)
        fixture.send(MotionEvent.ACTION_MOVE, end.x, end.y + grabOffset, downTime)
        fixture.surface.onPreDraw()
        assertEquals(before, fixture.surface.selectionSnapshotForTest())
        assertTrue(hapticRequests.isEmpty())
        fixture.send(
          MotionEvent.ACTION_MOVE,
          end.x + fixture.activity.resources.displayMetrics.density,
          end.y + grabOffset,
          downTime
        )
        fixture.surface.onPreDraw()
        assertEquals(before, fixture.surface.selectionSnapshotForTest())
        assertTrue(hapticRequests.isEmpty())

        val changedX = fixture.pointInText(fixture.first.text, utf16Offset = 5).first
        fixture.send(MotionEvent.ACTION_MOVE, changedX, end.y + grabOffset, downTime)
        fixture.surface.onPreDraw()
        assertTrue(fixture.surface.selectionSnapshotForTest() != before)
        assertEquals(listOf(android.view.HapticFeedbackConstants.TEXT_HANDLE_MOVE), hapticRequests)
        fixture.send(MotionEvent.ACTION_UP, changedX, end.y + grabOffset, downTime)

        assertTrue(fixture.surface.selectAllForTest())
        fixture.surface.onPreDraw()
        val selectAllRange = requireNotNull(fixture.surface.selectionSnapshotForTest())
        val selectAllCopy = fixture.surface.copySelectionToClipboardForTest()
        val selectAllStart = requireNotNull(fixture.surface.overlayHandlesForTest().first)
        hapticRequests.clear()
        val selectAllDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, selectAllStart.x, selectAllStart.y, selectAllDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, selectAllStart.x, selectAllStart.y, selectAllDownTime)
        fixture.surface.onPreDraw()
        assertEquals(selectAllRange, fixture.surface.selectionSnapshotForTest())
        assertEquals(selectAllCopy, fixture.surface.copySelectionToClipboardForTest())
        assertTrue(hapticRequests.isEmpty())
        fixture.send(MotionEvent.ACTION_UP, selectAllStart.x, selectAllStart.y, selectAllDownTime)
        assertEquals(selectAllRange, fixture.surface.selectionSnapshotForTest())
        assertTrue(hapticRequests.isEmpty())
        fixture.close()
      }
    }
  }

  @Test
  fun singleLineHandleKeepsTrackingOutsideTheTextBounds() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.first.text.layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        )
      }
      val target = holdLongPressSelection(scenario, fixture)
      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        val handle = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val gripY = handle.y + 24f * fixture.activity.resources.displayMetrics.density
        val downTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, handle.x, gripY, downTime)
        for (offset in listOf(4, 5, 6, 7, 5, 4)) {
          val x = fixture.pointInText(fixture.first.text, offset).first
          val beforeFrame = fixture.surface.selectionSnapshotForTest()
          fixture.send(MotionEvent.ACTION_MOVE, x, gripY + 6f, downTime)
          assertEquals(beforeFrame, fixture.surface.selectionSnapshotForTest())
          fixture.surface.onPreDraw()
          assertEquals(offset, fixture.surface.selectionSnapshotForTest()?.end?.utf16Offset)
          val expected = fixture.expectedHandleHotspot(fixture.first.text, offset)
          val actual = requireNotNull(fixture.surface.overlayHandlesForTest().second)
          assertEquals(expected.first, actual.x, 2f)
          assertEquals(expected.second, actual.y, 2f)
        }
        fixture.send(MotionEvent.ACTION_UP, fixture.pointInText(fixture.first.text, 6).first, gripY + 6f, downTime)
        assertEquals(6, fixture.surface.selectionSnapshotForTest()?.end?.utf16Offset)
        val start = requireNotNull(fixture.surface.overlayHandlesForTest().first)
        val startGrip = start.y + 24f * fixture.activity.resources.displayMetrics.density
        val startDown = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, start.x, startGrip, startDown)
        for (offset in listOf(2, 3, 1, 0)) {
          fixture.send(MotionEvent.ACTION_MOVE, fixture.pointInText(fixture.first.text, offset).first, startGrip + 6f, startDown)
          fixture.surface.onPreDraw()
          assertEquals(offset, fixture.surface.selectionSnapshotForTest()?.start?.utf16Offset)
          val expected = fixture.expectedHandleHotspot(fixture.first.text, offset)
          val actual = requireNotNull(fixture.surface.overlayHandlesForTest().first)
          assertEquals(expected.first, actual.x, 2f)
          assertEquals(expected.second, actual.y, 2f)
        }
        fixture.send(MotionEvent.ACTION_CANCEL, start.x, startGrip, startDown)
        fixture.close()
      }
    }
  }

  @Test
  fun uniqueVerticalWinnerDoesNotNeedOffTargetLineBounds() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      var alignmentReads = 0
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        val probe = object : android.text.style.AlignmentSpan {
          override fun getAlignment(): Layout.Alignment {
            alignmentReads++
            return Layout.Alignment.ALIGN_NORMAL
          }
        }
        fixture.last.text.text = SpannableString("gamma").apply {
          setSpan(probe, 0, length, Spanned.SPAN_PARAGRAPH)
        }
        // Visit this unselected row before finding the target, just as after recycling.
        fixture.mountTogether(fixture.last, fixture.first, fixture.second)
      }
      val target = holdLongPressSelection(scenario, fixture)
      scenario.onActivity {
        val initial = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val goal = fixture.expectedHandleHotspot(fixture.second.text, 3)
        val x = target.first + (goal.first - initial.x)
        val y = target.second + (goal.second - initial.y)
        if (Build.VERSION.SDK_INT >= 34) {
          val probe = requireNotNull(fixture.last.text.layout)
          alignmentReads = 0
          probe.getLineLeft(0)
          probe.getLineRight(0)
          assertTrue("The span must observe direct width queries", alignmentReads > 0)
        }
        alignmentReads = 0
        fixture.send(MotionEvent.ACTION_MOVE, x, y, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        val readsDuringMove = alignmentReads
        val end = requireNotNull(fixture.surface.selectionSnapshotForTest()).end
        assertEquals("second", end.rowKey)
        assertEquals(3, end.utf16Offset)
        val actual = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        assertEquals(goal.first, actual.x, 2f)
        assertEquals(goal.second, actual.y, 2f)
        // Older devices obtain the glyph bottom from a cursor path, which can read alignment.
        if (Build.VERSION.SDK_INT >= 34) assertEquals(0, readsDuringMove)
        fixture.send(MotionEvent.ACTION_CANCEL, x, y, fixture.gestureDownTime)
        fixture.close()
      }
    }
  }

  @Test
  fun overlappingColumnsKeepTheirOwnClipWhenTheEndpointMovesBack() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()
      val target = holdLongPressSelection(scenario, fixture)
      scenario.onActivity {
        val surface = fixture.surface
        val initial = requireNotNull(surface.overlayHandlesForTest().second)
        val dx = initial.x - target.first
        val dy = initial.y - target.second
        val columns = LinearLayout(fixture.activity).apply {
          orientation = LinearLayout.HORIZONTAL
          layoutDirection = View.LAYOUT_DIRECTION_LTR
          for (cell in listOf(fixture.second, fixture.last)) {
            addView(cell.root, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
          }
        }
        fixture.mountRoot(columns)
        surface.measure(
          View.MeasureSpec.makeMeasureSpec(surface.width, View.MeasureSpec.EXACTLY),
          View.MeasureSpec.makeMeasureSpec(surface.height, View.MeasureSpec.EXACTLY)
        )
        surface.layout(surface.left, surface.top, surface.right, surface.bottom)
        val left = fixture.second.text
        left.scrollTo((requireNotNull(left.layout).getPrimaryHorizontal(2) / 3f).toInt(), 0)
        fun moveTo(text: TextView, row: String, offset: Int) {
          val hotspot = fixture.expectedHandleHotspot(text, offset)
          fixture.send(MotionEvent.ACTION_MOVE, hotspot.first - dx, hotspot.second - dy, fixture.gestureDownTime)
          surface.onPreDraw()
          val end = requireNotNull(surface.selectionSnapshotForTest()).end
          assertEquals(row, end.rowKey)
          assertEquals(offset, end.utf16Offset)
          val point = requireNotNull(surface.overlayHandlesForTest().second)
          assertEquals(hotspot.first, point.x, 2f)
          assertEquals(hotspot.second, point.y, 2f)
        }
        moveTo(fixture.last.text, "last", 3)
        moveTo(left, "second", 2)
        moveTo(fixture.last.text, "last", 2)
        fixture.send(MotionEvent.ACTION_CANCEL, target.first, target.second, fixture.gestureDownTime)
        fixture.close()
      }
    }
  }

  @Test
  fun equallyNearRecycledRowsUseDocumentOrderInsteadOfMountOrder() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()
      val target = holdLongPressSelection(scenario, fixture)
      scenario.onActivity {
        val handle = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val dx = handle.x - target.first
        val dy = handle.y - target.second
        val recycled = FrameLayout(fixture.activity)
        // Identical geometry, reverse mounting order, and no mounted previous endpoint.
        for (cell in listOf(fixture.last, fixture.second)) {
          recycled.addView(cell.root, FrameLayout.LayoutParams(500, 200))
        }
        fixture.mountRoot(recycled)
        val surface = fixture.surface
        surface.measure(
          View.MeasureSpec.makeMeasureSpec(surface.width, View.MeasureSpec.EXACTLY),
          View.MeasureSpec.makeMeasureSpec(surface.height, View.MeasureSpec.EXACTLY)
        )
        surface.layout(surface.left, surface.top, surface.right, surface.bottom)
        val hotspot = fixture.expectedHandleHotspot(fixture.second.text, 0)
        fixture.send(MotionEvent.ACTION_MOVE, hotspot.first - dx, hotspot.second - dy, fixture.gestureDownTime)
        surface.onPreDraw()
        assertEquals("second", surface.selectionSnapshotForTest()?.end?.rowKey)
        assertEquals(0, surface.selectionSnapshotForTest()?.end?.utf16Offset)
        val actual = requireNotNull(surface.overlayHandlesForTest().second)
        assertEquals(hotspot.first, actual.x, 2f)
        assertEquals(hotspot.second, actual.y, 2f)
        fixture.send(MotionEvent.ACTION_CANCEL, target.first, target.second, fixture.gestureDownTime)
        fixture.close()
      }
    }
  }

  @Test
  fun heldLongPressCrossesLinesAndKeepsCombiningCharactersWhole() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val value = "one two\nthree \uD83D\uDE00 e\u0301\nlast line"
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.configureFirstText(value, View.TEXT_DIRECTION_FIRST_STRONG_LTR, View.LAYOUT_DIRECTION_LTR)
      }
      val target = holdLongPressSelection(scenario, fixture)
      scenario.onActivity {
        val initial = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val dx = initial.x - target.first
        val dy = initial.y - target.second
        for (offset in listOf(5, 11, 16, 19, value.length, 22, 11, 5)) {
          val hotspot = fixture.expectedHandleHotspot(fixture.first.text, offset)
          fixture.send(MotionEvent.ACTION_MOVE, hotspot.first - dx, hotspot.second - dy + 6f, fixture.gestureDownTime)
          fixture.surface.onPreDraw()
          assertEquals(offset, fixture.surface.selectionSnapshotForTest()?.end?.utf16Offset)
          val handle = requireNotNull(fixture.surface.overlayHandlesForTest().second)
          assertEquals(hotspot.first, handle.x, 2f)
          assertEquals(hotspot.second, handle.y, 2f)
        }
        fixture.send(MotionEvent.ACTION_CANCEL, target.first, target.second, fixture.gestureDownTime)
        assertTrue(fixture.surface.interactionStateForTest().active)
        assertFalse(fixture.surface.interactionStateForTest().ownsGesture)
        assertEquals(5, fixture.surface.selectionSnapshotForTest()?.end?.utf16Offset)
        fixture.close()
      }
    }
  }

  @Test
  fun longPressDragKeepsTheWordEndpointUnderASmallMove() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val hapticRequests = mutableListOf<Int>()
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.hapticFeedbackObserverForTest = hapticRequests::add
      }
      val target = holdLongPressSelection(scenario, fixture)

      scenario.onActivity {
        val before = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals(0, before.start.utf16Offset)
        assertEquals(3, before.end.utf16Offset)
        hapticRequests.clear()

        val movedX = target.first + fixture.activity.resources.displayMetrics.density
        fixture.send(MotionEvent.ACTION_MOVE, movedX, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        assertEquals(before, fixture.surface.selectionSnapshotForTest())
        assertTrue(hapticRequests.isEmpty())
        fixture.send(MotionEvent.ACTION_UP, movedX, target.second, fixture.gestureDownTime)
        assertEquals(before, fixture.surface.selectionSnapshotForTest())
        assertTrue(hapticRequests.isEmpty())
        fixture.close()
      }
    }
  }

  @Test
  fun selectingAllReplacesSelectAllWithDirectCopyAction() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()
      val target = holdLongPressSelection(scenario, fixture)

      scenario.onActivity { activity ->
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        assertEquals(true to true, fixture.surface.selectionMenu?.copyAndSelectAllVisible())

        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.selectAll, 0) == true)

        assertEquals(true to false, fixture.surface.selectionMenu?.copyAndSelectAllVisible())
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals(
          "one two\n[sticker]\nbeta\ngammaA[inline]B",
          clipboard.primaryClip?.getItemAt(0)?.text?.toString()
        )
        fixture.close()
      }
    }
  }

  @Test
  fun clipboardWriteDenialKeepsSelectionAndAllowsRetry() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.clipboardWriterForTest = { throw SecurityException("injected clipboard denial") }
      }
      val target = holdLongPressSelection(scenario, fixture)
      releaseLongPressSelection(scenario, fixture, target)
      scenario.onActivity { activity ->
        val selected = fixture.surface.selectionSnapshotForTest()
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        assertEquals(selected, fixture.surface.selectionSnapshotForTest())
        assertTrue(fixture.surface.interactionStateForTest().hasActionMode)
        fixture.surface.clipboardWriterForTest = { throw RuntimeException("platform clipboard unavailable") }
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        assertEquals(selected, fixture.surface.selectionSnapshotForTest())
        assertTrue(fixture.surface.interactionStateForTest().hasActionMode)
        fixture.surface.clipboardWriterForTest = null
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals("one", clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        fixture.close()
      }
    }
  }

  @Test
  fun longUnicodeDocumentCopiesCompletelyToPlatformClipboard() {
    val longText = "完整复制🙂中文\n".repeat(10_000)
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.pendingRevision = "long-copy"
        fixture.surface.pendingRows = listOf(
          ForumSelectionRowDefinition("doc", "first", "native-first", textToken("one two", "\n")),
          ForumSelectionRowDefinition("doc", "long", "native-long", textToken(longText, ""))
        )
        fixture.surface.commitProps()
      }
      val target = holdLongPressSelection(scenario, fixture)
      releaseLongPressSelection(scenario, fixture, target)
      scenario.onActivity { activity ->
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.selectAll, 0) == true)
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val actual = clipboard.primaryClip?.getItemAt(0)?.text?.toString()
        // Do not include document text in assertion output or device logs.
        assertTrue("clipboard must contain the complete Unicode document", actual == "one two\n" + longText)
        fixture.close()
      }
    }
  }

  @Test
  fun systemTextActionsShowImmediateAndDelayedDeviceActionsForTheSelection() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: SurfaceFixture
      lateinit var selectedRange: ForumSelectionRange
      lateinit var selectedMode: ActionMode
      var selectedText = ""
      val publications = mutableListOf<Pair<String, (List<ForumSelectionSystemAction>) -> Unit>>()
      val invocations = mutableListOf<String>()
      scenario.onActivity { activity ->
        fixture = SurfaceFixture(activity)
        fixture.surface.systemActionLoaderForTest = { text, publish ->
          selectedText = text
          publications += text to publish
          listOf(recordingSystemAction("process", "Test Process", text, invocations))
        }
      }
      try {
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        val target = holdLongPressSelection(scenario, fixture)

        scenario.onActivity {
          fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
          assertEquals("one", selectedText)
          assertEquals(
            listOf("Test Process"),
            fixture.surface.selectionMenu.titles().filter { it.startsWith("Test ") }
          )
          fixture.surface.onPreDraw()
          selectedRange = requireNotNull(fixture.surface.selectionSnapshotForTest())
          selectedMode = fixture.mode
          assertTrue(fixture.surface.isAttachedToWindow)
          assertEquals(1, publications.size)
          val end = requireNotNull(fixture.surface.overlayHandlesForTest().second)
          val downTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, end.x, end.y, downTime)
          assertTrue(fixture.surface.interactionStateForTest().ownsGesture)
          fixture.send(MotionEvent.ACTION_UP, end.x, end.y, downTime)
          assertEquals(selectedRange, fixture.surface.selectionSnapshotForTest())
          assertTrue(selectedMode === fixture.mode)
        }
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        assertEquals(2, publications.size)
        assertEquals("one", publications.first().first)
        assertEquals(publications.first().first, publications.last().first)

        publications.first().second(
          listOf(recordingSystemAction("stale", "Test Stale", "one", invocations))
        )
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        scenario.onActivity {
          assertTrue(fixture.surface.isAttachedToWindow)
          assertTrue(selectedMode === fixture.mode)
          assertEquals(selectedRange, fixture.surface.selectionSnapshotForTest())
          assertFalse(
            "retired same-value request must not publish actions",
            fixture.surface.selectionMenu.titles().contains("Test Stale")
          )
          assertFalse(fixture.surface.selectionMenu.clickTitle("Test Stale"))
          assertEquals(
            listOf("Test Process"),
            fixture.surface.selectionMenu.titles().filter { it.startsWith("Test ") }
          )
        }

        publications.last().second(
          listOf(recordingSystemAction("remote", "Test Remote", selectedText, invocations))
        )
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        scenario.onActivity {
          assertEquals(
            listOf("Test Process", "Test Remote"),
            fixture.surface.selectionMenu.titles().filter { it.startsWith("Test ") }
          )
          assertTrue(fixture.surface.selectionMenu.clickTitle("Test Process"))
          assertTrue(fixture.surface.selectionMenu.clickTitle("Test Remote"))
          assertEquals(listOf("process:one", "remote:one"), invocations)
        }
      } finally {
        scenario.onActivity { fixture.close() }
      }
    }
  }

  @Test
  @SdkSuppress(minSdkVersion = 34)
  fun visibleSelectionMenuLaunchesItsClassifierActivityOnClick() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val launched = CountDownLatch(1)
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        if (intent.getStringExtra(EXTRA_RECEIVED_ACTION) == TEST_CLASSIFIER_ACTION) launched.countDown()
      }
    }
    context.registerReceiver(receiver, IntentFilter(ACTION_PROCESS_TEXT_RESULT), Context.RECEIVER_EXPORTED)
    try {
      ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
        lateinit var fixture: SurfaceFixture
        scenario.onActivity { activity ->
          fixture = SurfaceFixture(activity)
          val action = testClassifierActivityAction(activity, instrumentation.context.packageName)
          fixture.surface.systemActionLoaderForTest = { _, _ ->
            TextClassifierApi28.fromRemoteActions(fixture.surface, listOf(action))
          }
        }
        try {
          instrumentation.waitForIdleSync()
          val point = holdLongPressSelection(scenario, fixture)
          releaseLongPressSelection(scenario, fixture, point)
          assertEquals(1L, launched.count)
          scenario.onActivity {
            assertTrue(fixture.surface.selectionMenu.clickTitle("Open classified text"))
          }
          assertTrue("The classifier Activity must receive the menu action", launched.await(5, TimeUnit.SECONDS))
        } finally {
          scenario.onActivity { fixture.close() }
        }
      }
    } finally {
      context.unregisterReceiver(receiver)
    }
  }

  @Test
  fun systemTextActionsRejectDisabledCancelledAndStaleSelectionSnapshots() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val delayedActions = mutableListOf<Pair<String, (List<ForumSelectionSystemAction>) -> Unit>>()
      val invocations = mutableListOf<String>()
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.systemActionLoaderForTest = { text, publish ->
          delayedActions += text to publish
          if (text == "one") {
            listOf(
              recordingSystemAction("old", "Test Old", text, invocations),
              recordingSystemAction("disabled", "Test Disabled", text, invocations, enabled = false)
            )
          } else {
            listOf(recordingSystemAction("current", "Test Current", text, invocations))
          }
        }
      }
      val target = holdLongPressSelection(scenario, fixture)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        assertEquals("one", delayedActions.single().first)
        fixture.surface.selectionMenu.clickTitle("Test Disabled")
        assertTrue(invocations.isEmpty())

        val staleSelection = delayedActions.single()
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.selectAll, 0) == true)
        val currentSelection = delayedActions.last()
        assertEquals("one two\n[sticker]\nbeta\ngammaA[inline]B", currentSelection.first)

        staleSelection.second(
          listOf(recordingSystemAction("stale", "Test Stale", staleSelection.first, invocations))
        )

        assertEquals(
          listOf("Test Current"),
          fixture.surface.selectionMenu.titles().filter { it.startsWith("Test ") }
        )
        assertFalse(fixture.surface.selectionMenu.clickTitle("Test Old"))
        assertFalse(fixture.surface.selectionMenu.clickTitle("Test Stale"))
        assertTrue(fixture.surface.selectionMenu.clickTitle("Test Current"))
        assertEquals(listOf("current:${currentSelection.first}"), invocations)

        fixture.surface.cancelSelection()
        currentSelection.second(
          listOf(recordingSystemAction("cancelled", "Test Cancelled", currentSelection.first, invocations))
        )
        assertFalse(fixture.surface.selectionMenu.clickTitle("Test Cancelled"))
        assertEquals(listOf("current:${currentSelection.first}"), invocations)
        fixture.close()
      }
    }
  }

  @Test
  fun systemActionsWaitForTheLongPressReleaseBeforeLoading() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      var loaderCalls = 0
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.systemActionLoaderForTest = { _, _ ->
          loaderCalls += 1
          emptyList()
        }
      }

      val target = holdLongPressSelection(scenario, fixture)
      scenario.onActivity {
        assertEquals(0, loaderCalls)
        assertTrue(fixture.surface.interactionStateForTest().hasActionMode)
      }

      releaseLongPressSelection(scenario, fixture, target)
      scenario.onActivity {
        assertEquals(1, loaderCalls)
        fixture.close()
      }
    }
  }

  @Test
  fun systemActionLoaderFailureKeepsCopyAndSelectAllUsable() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.systemActionLoaderForTest = { _, _ -> error("loader failed") }
      }

      val target = holdLongPressSelection(scenario, fixture)
      releaseLongPressSelection(scenario, fixture, target)

      scenario.onActivity { activity ->
        assertEquals(true to true, fixture.surface.selectionMenu?.copyAndSelectAllVisible())
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.selectAll, 0) == true)
        assertEquals(true to false, fixture.surface.selectionMenu?.copyAndSelectAllVisible())
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals(
          "one two\n[sticker]\nbeta\ngammaA[inline]B",
          clipboard.primaryClip?.getItemAt(0)?.text?.toString()
        )
        fixture.close()
      }
    }
  }

  @Test
  fun failingDynamicActionKeepsTheSelectionAndCopyAction() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      var actionInvoked = false
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.systemActionLoaderForTest = { _, _ ->
          listOf(
            ForumSelectionSystemAction(
              key = "throwing",
              title = "Test Throwing",
              contentDescription = "Test Throwing",
              icon = null,
              enabled = true,
              invoke = {
                actionInvoked = true
                error("action failed")
              }
            )
          )
        }
      }

      val target = holdLongPressSelection(scenario, fixture)
      releaseLongPressSelection(scenario, fixture, target)

      scenario.onActivity { activity ->
        assertTrue(fixture.surface.selectionMenu.clickTitle("Test Throwing"))
        assertTrue(actionInvoked)
        assertTrue(fixture.surface.selectionSnapshotForTest() != null)
        assertTrue(fixture.surface.interactionStateForTest().hasActionMode)
        assertEquals(true, fixture.surface.selectionMenu?.copyAndSelectAllVisible()?.first)
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals("one", clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        fixture.close()
      }
    }
  }

  @Test
  fun actionModePrioritizesCopyAndPlacesFixedActionsBetweenPrimaryAndSecondarySuggestions() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var publishSmartActions: (List<ForumSelectionSystemAction>) -> Unit
      val invocations = mutableListOf<String>()
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.systemActionLoaderForTest = { text, publish ->
          publishSmartActions = publish
          listOf(
            recordingSystemAction(
              "process",
              "Test Process",
              text,
              invocations,
              order = 100,
              showAsAction = MenuItem.SHOW_AS_ACTION_IF_ROOM
            )
          )
        }
      }

      val target = holdLongPressSelection(scenario, fixture)
      releaseLongPressSelection(scenario, fixture, target)

      scenario.onActivity {
        publishSmartActions(
          listOf(
            recordingSystemAction(
              "primary",
              "Test Primary",
              "one",
              invocations,
              order = 0,
              showAsAction = MenuItem.SHOW_AS_ACTION_ALWAYS
            ),
            recordingSystemAction(
              "secondary",
              "Test Secondary",
              "one",
              invocations,
              order = 50,
              showAsAction = MenuItem.SHOW_AS_ACTION_NEVER
            )
          )
        )

        val policies = fixture.fixedDisplayPolicies()
        assertEquals(MenuItem.SHOW_AS_ACTION_ALWAYS, policies.getValue(android.R.id.copy))
        assertEquals(MenuItem.SHOW_AS_ACTION_IF_ROOM, policies.getValue(android.R.id.shareText))
        assertEquals(MenuItem.SHOW_AS_ACTION_IF_ROOM, policies.getValue(android.R.id.selectAll))
        val menu = fixture.mode.menu
        val items = (0 until menu.size()).map(menu::getItem)
        assertEquals(
          listOf("Test Primary", "copy", "share", "select all", "Test Secondary", "Test Process"),
          items.filter { it.isVisible }.map {
            when (it.itemId) {
              android.R.id.copy -> "copy"
              android.R.id.shareText -> "share"
              android.R.id.selectAll -> "select all"
              else -> it.title.toString()
            }
          }
        )
        fixture.close()
      }
    }
  }

  @Test
  fun successfulShareEndsTheActionModeAndSelection() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()

      val target = holdLongPressSelection(scenario, fixture)
      releaseLongPressSelection(scenario, fixture, target)

      scenario.onActivity { activity ->
        assertTrue(fixture.mode.menu.performIdentifierAction(android.R.id.shareText, 0))
        assertEquals(listOf(Intent.ACTION_CHOOSER), activity.startedActivitiesForTest.map { it.action })
        assertNull(fixture.surface.selectionSnapshotForTest())
        assertEquals(
          ForumSelectionInteractionState(active = false, hasActionMode = false, ownsGesture = false),
          fixture.surface.interactionStateForTest()
        )
        fixture.close()
      }
    }
  }

  @Test
  fun failedShareKeepsTheActionModeSelectionAndCopy() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: SurfaceFixture
      scenario.onActivity { activity ->
        fixture = SurfaceFixture(activity)
        activity.startActivityFailureForTest = SecurityException("share blocked")
      }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      val target = holdLongPressSelection(scenario, fixture)
      releaseLongPressSelection(scenario, fixture, target)

      scenario.onActivity { activity ->
        assertFalse(fixture.mode.menu.performIdentifierAction(android.R.id.shareText, 0))
        assertEquals(listOf(Intent.ACTION_CHOOSER), activity.startedActivitiesForTest.map { it.action })
        assertTrue(fixture.surface.selectionSnapshotForTest() != null)
        assertTrue(fixture.surface.interactionStateForTest().hasActionMode)
        assertEquals(true, fixture.surface.selectionMenu?.copyAndSelectAllVisible()?.first)
        activity.startActivityFailureForTest = null
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals("one", clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        fixture.close()
      }
    }
  }

  @Test
  fun handleAtTheSurfaceEdgeKeepsAFullWidthTouchTarget() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()
      val target = holdLongPressSelection(scenario, fixture)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        assertTrue(fixture.surface.selectAllForTest())
        fixture.surface.onPreDraw()
        val handles = fixture.surface.overlayHandlesForTest()
        val start = requireNotNull(handles.first)
        assertNull(handles.second)
        val targetSize = 48f * fixture.activity.resources.displayMetrics.density
        assertTrue(start.x < targetSize / 2f)

        val downTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, start.x + targetSize - 1f, start.y + 1f, downTime)

        assertTrue(fixture.surface.interactionStateForTest().ownsGesture)
        fixture.send(MotionEvent.ACTION_UP, start.x + targetSize - 1f, start.y + 1f, downTime)
        fixture.close()
      }
    }
  }

  @Test
  fun activeSelectionCancelsOnStationaryTapButSurvivesScrollGesture() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var selectionTarget: Pair<Float, Float>
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.first.text.setTextIsSelectable(false)
        fixture.reply.text.setTextIsSelectable(false)
        fixture.mountTogether(fixture.first, fixture.reply)
      }
      scenario.onActivity {
        selectionTarget = fixture.pointInText(fixture.first.text, utf16Offset = 5)
        fixture.gestureDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, selectionTarget.first, selectionTarget.second, fixture.gestureDownTime)
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        fixture.send(
          MotionEvent.ACTION_UP,
          selectionTarget.first,
          selectionTarget.second,
          fixture.gestureDownTime
        )
        val selected = requireNotNull(fixture.surface.selectionSnapshotForTest())
        val interactionTarget = fixture.pointInText(fixture.reply.text, utf16Offset = 2)
        val x = interactionTarget.first
        val y = interactionTarget.second
        val scrollDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, x, y, scrollDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, x, y + 10f * fixture.activity.resources.displayMetrics.density, scrollDownTime)
        fixture.send(MotionEvent.ACTION_UP, x, y + 10f * fixture.activity.resources.displayMetrics.density, scrollDownTime)
        assertEquals(selected, fixture.surface.selectionSnapshotForTest())
        assertTrue(fixture.surface.interactionStateForTest().active)

        fixture.tap(x to y)
        assertNull(fixture.surface.selectionSnapshotForTest())
        assertFalse(fixture.surface.interactionStateForTest().active)
        fixture.close()
      }
    }
  }

  @Test
  fun ordinaryChildReceivesRemainingPointerMovesAfterTheFirstPointerLifts() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val received = mutableListOf<Pair<Int, List<Int>>>()
      val selectionChanges = mutableListOf<Map<String, Any>>()
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.mountOnly(fixture.reply)
        fixture.reply.text.setTextIsSelectable(false)
        fixture.reply.text.setOnTouchListener { _, event ->
          received += event.actionMasked to List(event.pointerCount, event::getPointerId)
          true
        }
        fixture.surface.selectionChangeObserverForTest = { selectionChanges += it }
      }
      scenario.onActivity {
        try {
          val (x, y) = fixture.pointInText(fixture.reply.text, utf16Offset = 2)
          val step = 12f * fixture.activity.resources.displayMetrics.density
          val first = PointF(x, y)
          val remaining = PointF(x + 2f, y)
          val downTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, downTime, 0 to first)
          fixture.send(
            MotionEvent.ACTION_POINTER_DOWN or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT),
            downTime, 0 to first, 1 to remaining
          )
          remaining.offset(0f, -step)
          fixture.send(MotionEvent.ACTION_MOVE, downTime, 0 to first, 1 to remaining)
          fixture.send(MotionEvent.ACTION_POINTER_UP, downTime, 0 to first, 1 to remaining)
          remaining.offset(0f, -step)
          fixture.send(MotionEvent.ACTION_MOVE, downTime, 1 to remaining)
          remaining.offset(0f, -step)
          fixture.send(MotionEvent.ACTION_MOVE, downTime, 1 to remaining)
          fixture.send(MotionEvent.ACTION_UP, downTime, 1 to remaining)
          val handoff = received.toList()
          received.clear()

          val nextDownTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, x, y, nextDownTime)
          fixture.send(MotionEvent.ACTION_MOVE, x, y - step, nextDownTime)
          fixture.send(MotionEvent.ACTION_UP, x, y - step, nextDownTime)
          assertEquals(
            listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP),
            received.map { it.first }
          )
          assertNull(fixture.surface.selectionSnapshotForTest())
          assertFalse(fixture.surface.interactionStateForTest().active)
          assertFalse(fixture.surface.interactionStateForTest().ownsGesture)
          assertTrue(selectionChanges.isEmpty())
          assertEquals(
            listOf(
              MotionEvent.ACTION_DOWN to listOf(0),
              MotionEvent.ACTION_POINTER_DOWN to listOf(0, 1),
              MotionEvent.ACTION_MOVE to listOf(0, 1),
              MotionEvent.ACTION_POINTER_UP to listOf(0, 1),
              MotionEvent.ACTION_MOVE to listOf(1),
              MotionEvent.ACTION_MOVE to listOf(1),
              MotionEvent.ACTION_UP to listOf(1)
            ),
            handoff
          )
        } finally {
          fixture.close()
        }
      }
    }
  }

  @Test
  fun ordinaryChildKeepsReceivingMovesWhenSelectionBecomesEnabledDuringItsGesture() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val received = mutableListOf<Int>()
      val selectionChanges = mutableListOf<Map<String, Any>>()
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.mountOnly(fixture.reply)
        fixture.reply.text.setTextIsSelectable(false)
        fixture.reply.text.setOnTouchListener { _, event ->
          received += event.actionMasked
          true
        }
        fixture.surface.pendingEnabled = false
        fixture.surface.commitProps()
        fixture.surface.selectionChangeObserverForTest = { selectionChanges += it }
      }
      scenario.onActivity {
        try {
          val (x, y) = fixture.pointInText(fixture.reply.text, utf16Offset = 2)
          val step = 12f * fixture.activity.resources.displayMetrics.density
          val downTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, x, y, downTime)
          fixture.surface.pendingEnabled = true
          fixture.surface.commitProps()
          fixture.send(MotionEvent.ACTION_MOVE, x, y - step, downTime)
          fixture.send(MotionEvent.ACTION_MOVE, x, y - step * 2f, downTime)
          fixture.send(MotionEvent.ACTION_UP, x, y - step * 2f, downTime)
          val enabledDuringGesture = received.toList()
          received.clear()

          val nextDownTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, x, y, nextDownTime)
          fixture.send(MotionEvent.ACTION_MOVE, x, y - step, nextDownTime)
          fixture.send(MotionEvent.ACTION_UP, x, y - step, nextDownTime)
          assertEquals(listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP), received)
          assertNull(fixture.surface.selectionSnapshotForTest())
          assertFalse(fixture.surface.interactionStateForTest().active)
          assertFalse(fixture.surface.interactionStateForTest().ownsGesture)
          assertTrue(selectionChanges.isEmpty())
          assertEquals(
            listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE, MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP),
            enabledDuringGesture
          )
        } finally {
          fixture.close()
        }
      }
    }
  }

  @Test
  fun revisionChangeRetiresAPendingLongPressEvenWhenTheSameRowRemainsMounted() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()
      scenario.onActivity {
        val (x, y) = fixture.pointInText(fixture.first.text, utf16Offset = 5)
        val down = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, x, y, down)
        fixture.surface.commitProps()
        assertTrue(fixture.surface.hasSelectionGestureForTest())
        fixture.surface.pendingRevision = "revision-2"
        fixture.surface.commitProps()
        assertFalse(fixture.surface.hasSelectionGestureForTest())
        fixture.send(MotionEvent.ACTION_UP, x, y, down)
      }
      holdLongPressSelection(scenario, fixture)
      scenario.onActivity {
        assertTrue(fixture.surface.interactionStateForTest().active)
        fixture.close()
      }
    }
  }

  @Test
  fun removingTheSurfaceRetiresPendingAndOwnedPointerGestures() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: SurfaceFixture
      lateinit var parent: ViewGroup
      scenario.onActivity { activity ->
        fixture = SurfaceFixture(activity)
        fixture.first.text.setTextIsSelectable(false)
        parent = fixture.surface.parent as ViewGroup
      }
      try {
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        scenario.onActivity {
          assertTrue(fixture.surface.isAttachedToWindow)
          val (x, y) = fixture.pointInText(fixture.first.text, utf16Offset = 1)
          fixture.send(MotionEvent.ACTION_DOWN, x, y, SystemClock.uptimeMillis())
          assertTrue(fixture.surface.hasSelectionGestureForTest())
          assertFalse(fixture.surface.interactionStateForTest().ownsGesture)
          parent.removeView(fixture.surface)
          assertFalse(fixture.surface.isAttachedToWindow)
          assertFalse(fixture.surface.hasSelectionGestureForTest())
          assertFalse(fixture.surface.interactionStateForTest().ownsGesture)
          assertFalse(fixture.surface.interactionStateForTest().active)
          parent.addView(fixture.surface)
        }
        Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        scenario.onActivity {
          assertTrue(fixture.surface.isAttachedToWindow)
          assertNull(fixture.surface.selectionSnapshotForTest())
          assertFalse(fixture.surface.interactionStateForTest().active)
          assertFalse(fixture.surface.hasSelectionGestureForTest())
        }

        holdLongPressSelection(scenario, fixture)
        scenario.onActivity {
          assertTrue(fixture.surface.interactionStateForTest().active)
          assertTrue(fixture.surface.interactionStateForTest().ownsGesture)
          assertTrue(fixture.surface.hasSelectionGestureForTest())
          assertTrue(fixture.surface.selectionSnapshotForTest() != null)
          parent.removeView(fixture.surface)
          assertFalse(fixture.surface.isAttachedToWindow)
          assertNull(fixture.surface.selectionSnapshotForTest())
          assertFalse(fixture.surface.interactionStateForTest().active)
          assertFalse(fixture.surface.interactionStateForTest().ownsGesture)
          assertFalse(fixture.surface.interactionStateForTest().hasActionMode)
          assertFalse(fixture.surface.hasSelectionGestureForTest())
        }
      } finally {
        scenario.onActivity { fixture.close() }
      }
    }
  }

  @Test
  fun ordinaryLinkClickRunsOnceBeforeActiveSelectionCancels() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var selectionTarget: Pair<Float, Float>
      var linkClickCount = 0
      var replaceSelectionOnClick = false
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.installSecondLink {
          linkClickCount += 1
          if (replaceSelectionOnClick) {
            val previous = requireNotNull(fixture.surface.selectionSnapshotForTest())
            assertTrue(fixture.surface.selectAllForTest())
            assertFalse(previous == requireNotNull(fixture.surface.selectionSnapshotForTest()))
          }
        }
        fixture.mountTogether(fixture.first, fixture.second)
      }

      scenario.onActivity {
        fixture.tap(fixture.pointInText(fixture.second.text, utf16Offset = 2))
        assertEquals(1, linkClickCount)
        linkClickCount = 0
        selectionTarget = fixture.pointInText(fixture.first.text, utf16Offset = 1)
        fixture.gestureDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, selectionTarget.first, selectionTarget.second, fixture.gestureDownTime)
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        fixture.send(
          MotionEvent.ACTION_UP,
          selectionTarget.first,
          selectionTarget.second,
          fixture.gestureDownTime
        )
        assertTrue(fixture.surface.interactionStateForTest().active)

        replaceSelectionOnClick = true
        fixture.tap(fixture.pointInText(fixture.second.text, utf16Offset = 2))
        assertEquals(1, linkClickCount)
        assertNull(fixture.surface.selectionSnapshotForTest())
        assertFalse(fixture.surface.interactionStateForTest().active)
        fixture.close()
      }
    }
  }

  @Test
  fun markedOpeningRowOwnsLongPressWithoutNativeSelectableTextWhileUnmarkedReplyDoesNot() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: SurfaceFixture
      lateinit var openingTarget: Pair<Float, Float>
      scenario.onActivity { activity ->
        fixture = SurfaceFixture(activity)
        fixture.first.text.setTextIsSelectable(false)
        fixture.first.root.addView(
          TextView(activity).apply {
            text = "decorative"
            setTextIsSelectable(false)
          },
          0
        )
        fixture.mountTogether(fixture.first, fixture.reply)
      }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        val replyTarget = fixture.pointInText(fixture.reply.text, utf16Offset = 2)
        val replyDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, replyTarget.first, replyTarget.second, replyDownTime)
        assertFalse(fixture.surface.hasSelectionGestureForTest())
        fixture.send(MotionEvent.ACTION_CANCEL, replyTarget.first, replyTarget.second, replyDownTime)

        openingTarget = fixture.pointInText(fixture.first.text, utf16Offset = 5)
        fixture.gestureDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, openingTarget.first, openingTarget.second, fixture.gestureDownTime)
        assertTrue("marked opening row should arm the coordinator", fixture.surface.hasSelectionGestureForTest())
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        assertTrue("stationary long press should activate custom selection", fixture.surface.interactionStateForTest().active)
        assertTrue(fixture.surface.interactionStateForTest().hasActionMode)
        assertEquals("two", fixture.surface.copySelectionToClipboardForTest())
        fixture.send(MotionEvent.ACTION_UP, openingTarget.first, openingTarget.second, fixture.gestureDownTime)
        fixture.close()
      }
    }
  }

  @Test
  fun movePastToleranceAndBackWithinOneAndroidEventCancelsLongPress() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()

      for ((dx, dy) in listOf(8f to 0f, 0f to 8f)) {
        lateinit var target: Pair<Float, Float>
        var downTime = 0L
        scenario.onActivity {
          target = fixture.pointInText(fixture.first.text, utf16Offset = 5)
          val (x, y) = target
          val density = fixture.surface.resources.displayMetrics.density
          downTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, x, y, downTime)
          assertTrue(fixture.surface.hasSelectionGestureForTest())
          val move = MotionEvent.obtain(downTime, downTime + 1, MotionEvent.ACTION_MOVE, x + dx * density, y + dy * density, 0)
          try {
            move.addBatch(downTime + 2, x, y, 1f, 1f, 0)
            assertEquals(1, move.historySize)
            fixture.surface.dispatchTouchEvent(move)
          } finally {
            move.recycle()
          }
        }
        Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
        scenario.onActivity {
          assertFalse("Batched drag ($dx, $dy) must not open selection", fixture.surface.interactionStateForTest().active)
          fixture.send(MotionEvent.ACTION_UP, target.first, target.second, downTime)
        }
      }
      scenario.onActivity { fixture.close() }
    }
  }

  @Test
  fun recycleAndAutoScrollPreserveLogicalRangeAndFixedCopy() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle()

      scenario.onActivity {
        val target = fixture.pointInText(fixture.first.text, utf16Offset = 5)
        fixture.send(MotionEvent.ACTION_DOWN, target.first, target.second, fixture.gestureDownTime)
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      scenario.onActivity {
        val selected = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals("first", selected.start.rowKey)
        assertEquals(4, selected.start.utf16Offset)
        assertEquals(7, selected.end.utf16Offset)
        assertTrue(fixture.surface.interactionStateForTest().active)
        assertTrue(fixture.surface.interactionStateForTest().hasActionMode)
      }

      fun dragToEdge() {
        fixture.send(
          MotionEvent.ACTION_MOVE,
          fixture.surface.width - 2f,
          fixture.surface.height - 1f,
          fixture.gestureDownTime
        )
        fixture.surface.onPreDraw()
      }

      scenario.onActivity { fixture.mountOnly(fixture.media) }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      scenario.onActivity {
        dragToEdge()
        assertEquals("first", fixture.surface.selectionSnapshotForTest()?.end?.rowKey)
      }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity { fixture.mountOnly(fixture.second) }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      scenario.onActivity {
        dragToEdge()
        assertEquals("second", fixture.surface.selectionSnapshotForTest()?.end?.rowKey)
      }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity { fixture.mountOnly(fixture.last) }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      scenario.onActivity {
        dragToEdge()
        assertEquals("last", fixture.surface.selectionSnapshotForTest()?.end?.rowKey)
        fixture.send(
          MotionEvent.ACTION_UP,
          fixture.surface.width - 2f,
          fixture.surface.height - 1f,
          fixture.gestureDownTime
        )
        assertEquals("two\n[sticker]\nbeta\ngamma", fixture.surface.copySelectionToClipboardForTest())
        val clipboard = fixture.activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals("two\n[sticker]\nbeta\ngamma", clipboard.primaryClip?.getItemAt(0)?.text?.toString())
      }

      scenario.onActivity { fixture.close() }
    }
  }

  @Test
  fun handleCrossingKeepsAnchorIdentityAndRevisionChangeCancels() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.mountTogether(fixture.first, fixture.last)
      }
      val target = holdLongPressSelection(scenario, fixture, utf16Offset = 5)

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        val initialEnd = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val lastEnd = fixture.pointInText(fixture.last.text, utf16Offset = fixture.last.text.text.length)
        val extendDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, initialEnd.x, initialEnd.y, extendDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, lastEnd.first, lastEnd.second, extendDownTime)
        fixture.send(MotionEvent.ACTION_UP, lastEnd.first, lastEnd.second, extendDownTime)

        fixture.surface.onPreDraw()
        val visibleEnd = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val beforeStart = fixture.pointInText(fixture.first.text, utf16Offset = 0)
        val crossingDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, visibleEnd.x, visibleEnd.y, crossingDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, beforeStart.first, beforeStart.second, crossingDownTime)
        fixture.send(MotionEvent.ACTION_UP, beforeStart.first, beforeStart.second, crossingDownTime)

        val reversed = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals("first", reversed.start.rowKey)
        assertEquals(4, reversed.start.utf16Offset)
        assertEquals("first", reversed.end.rowKey)
        assertEquals(0, reversed.end.utf16Offset)

        fixture.surface.onPreDraw()
        val visibleStart = requireNotNull(fixture.surface.overlayHandlesForTest().first)
        val regrabDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, visibleStart.x, visibleStart.y, regrabDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, lastEnd.first, lastEnd.second, regrabDownTime)
        fixture.send(MotionEvent.ACTION_UP, lastEnd.first, lastEnd.second, regrabDownTime)

        val restored = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals("first", restored.start.rowKey)
        assertEquals(4, restored.start.utf16Offset)
        assertEquals("last", restored.end.rowKey)
        assertEquals(fixture.last.text.text.length, restored.end.utf16Offset)

        fixture.surface.pendingRevision = "revision-2"
        fixture.surface.commitProps()
        assertNull(fixture.surface.selectionSnapshotForTest())
        assertEquals(ForumSelectionInteractionState(false, false, false), fixture.surface.interactionStateForTest())
        assertEquals(null to null, fixture.surface.overlayHandlesForTest())
        fixture.close()
      }
    }
  }

  @Test
  fun unmountedSelectionEndpointsRepaintInReverseMountOrderWithoutReversingTheCopiedText() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var rows: List<TextView>
      lateinit var clean: List<Bitmap>
      lateinit var highlighted: List<Bitmap>
      lateinit var inlineGeometry: TextGeometry
      lateinit var target: Pair<Float, Float>
      lateinit var selection: ForumSelectionRange
      var copied: String? = null
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.surface.clipboardWriterForTest = { clip -> copied = clip.getItemAt(0).text.toString() }
        fixture.surface.pendingRevision = "reverse-mount-order"
        fixture.surface.pendingRows = listOf(
          ForumSelectionRowDefinition("doc", "first", "native-first", textToken("one two", "\n")),
          ForumSelectionRowDefinition("doc", "inline", "native-inline", inlineToken()),
          ForumSelectionRowDefinition("doc", "last", "native-last", textToken("gamma", ""))
        )
        fixture.surface.commitProps()
        fixture.mountTogether(fixture.first, fixture.inline, fixture.last)
        rows = listOf(fixture.first.text, fixture.inline.text, fixture.last.text)
      }
      scenario.onActivity {
        clean = rows.map(fixture::drawFirstTextLine)
        inlineGeometry = fixture.geometry(fixture.inline.text, 1, 2)
        target = fixture.pointInText(fixture.first.text, 5)
        fixture.gestureDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, target.first, target.second, fixture.gestureDownTime)
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        fixture.surface.onPreDraw()
        val endHandle = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val last = fixture.pointInText(fixture.last.text, fixture.last.text.length())
        val downTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, endHandle.x, endHandle.y, downTime)
        fixture.send(MotionEvent.ACTION_MOVE, last.first, last.second, downTime)
        fixture.send(MotionEvent.ACTION_UP, last.first, last.second, downTime)
        fixture.surface.onPreDraw()
        selection = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals("first", selection.start.rowKey)
        assertEquals("last", selection.end.rowKey)
        highlighted = rows.map(fixture::drawFirstTextLine)
        highlighted.forEachIndexed { index, pixels -> assertFalse(clean[index].sameAs(pixels)) }
        fixture.mountOnly(fixture.inline)
      }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      scenario.onActivity {
        fixture.surface.onPreDraw()
        assertEquals(selection, fixture.surface.selectionSnapshotForTest())
        val middle = fixture.drawFirstTextLine(fixture.inline.text)
        assertTrue("the mounted inline row keeps its highlight", highlighted[1].sameAs(middle))
        middle.recycle()
        fixture.mountTogether(fixture.last, fixture.inline, fixture.first)
      }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      scenario.onActivity {
        fixture.surface.onPreDraw()
        assertEquals(selection, fixture.surface.selectionSnapshotForTest())
        assertEquals(inlineGeometry, fixture.geometry(fixture.inline.text, 1, 2))
        rows.forEachIndexed { index, row ->
          val restored = fixture.drawFirstTextLine(row)
          assertTrue("row $index regains the same selected pixels", highlighted[index].sameAs(restored))
          restored.recycle()
        }
        assertTrue(fixture.surface.selectionMenu?.performIdentifierAction(android.R.id.copy, 0) == true)
        assertEquals("two\nA[inline]Bgamma", copied)
        (clean + highlighted).forEach(Bitmap::recycle)
        fixture.close()
      }
    }
  }

  @Test
  fun replacementSpanBoundaryAffinityPreservesGeometry() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var geometryBeforeSelection: TextGeometry
      lateinit var inlineTarget: Pair<Float, Float>
      var inlineGestureDownTime = 0L
      val fixture = scenario.mountAndWaitForIdle { fixture ->
        fixture.mountOnly(fixture.inline)
        fixture.surface.pendingRevision = "revision-inline"
        fixture.surface.commitProps()
      }
      scenario.onActivity {
        geometryBeforeSelection = fixture.geometry(fixture.inline.text, 1, 2)
        inlineTarget = fixture.pointInLayout(fixture.inline.text, 2, 4f)
        inlineGestureDownTime = SystemClock.uptimeMillis()
        fixture.send(MotionEvent.ACTION_DOWN, inlineTarget.first, inlineTarget.second, inlineGestureDownTime)
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, inlineTarget.first, inlineTarget.second, inlineGestureDownTime)
        fixture.surface.onPreDraw()
        val fullHandles = fixture.surface.overlayHandlesForTest()
        val beforeMedia = fixture.pointInLayout(fixture.inline.text, 1)
        val afterMedia = fixture.pointInLayout(fixture.inline.text, 2)

        val startDownTime = SystemClock.uptimeMillis()
        val fullStart = requireNotNull(fullHandles.first)
        fixture.send(MotionEvent.ACTION_DOWN, fullStart.x, fullStart.y, startDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, beforeMedia.first, beforeMedia.second, startDownTime)
        fixture.send(MotionEvent.ACTION_UP, beforeMedia.first, beforeMedia.second, startDownTime)

        fixture.surface.onPreDraw()
        val endDownTime = SystemClock.uptimeMillis()
        val fullEnd = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        fixture.send(MotionEvent.ACTION_DOWN, fullEnd.x, fullEnd.y, endDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, afterMedia.first, afterMedia.second, endDownTime)
        fixture.send(MotionEvent.ACTION_UP, afterMedia.first, afterMedia.second, endDownTime)

        val mediaOnly = requireNotNull(fixture.surface.selectionSnapshotForTest())
        assertEquals(1, mediaOnly.start.utf16Offset)
        assertEquals(ForumSelectionAffinity.Upstream, mediaOnly.start.affinity)
        assertEquals(1, mediaOnly.end.utf16Offset)
        assertEquals(ForumSelectionAffinity.Downstream, mediaOnly.end.affinity)
        assertEquals("[inline]", fixture.surface.copySelectionToClipboardForTest())
        assertEquals(geometryBeforeSelection, fixture.geometry(fixture.inline.text, 1, 2))

        fixture.surface.onPreDraw()
        val stationaryAfterMedia = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        val afterText = fixture.pointInLayout(fixture.inline.text, 3)
        val crossDownTime = SystemClock.uptimeMillis()
        val movingBeforeMedia = requireNotNull(fixture.surface.overlayHandlesForTest().first)
        fixture.send(MotionEvent.ACTION_DOWN, movingBeforeMedia.x, movingBeforeMedia.y, crossDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, afterText.first, afterText.second, crossDownTime)
        fixture.send(MotionEvent.ACTION_UP, afterText.first, afterText.second, crossDownTime)
        fixture.surface.onPreDraw()
        val stationaryNowVisibleStart = requireNotNull(fixture.surface.overlayHandlesForTest().first)
        assertEquals(stationaryAfterMedia.x, stationaryNowVisibleStart.x, 0.5f)
        assertEquals(stationaryAfterMedia.y, stationaryNowVisibleStart.y, 0.5f)

        val restoreDownTime = SystemClock.uptimeMillis()
        val movingAfterText = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        fixture.send(MotionEvent.ACTION_DOWN, movingAfterText.x, movingAfterText.y, restoreDownTime)
        fixture.send(MotionEvent.ACTION_MOVE, beforeMedia.first, beforeMedia.second, restoreDownTime)
        fixture.send(MotionEvent.ACTION_UP, beforeMedia.first, beforeMedia.second, restoreDownTime)
        assertEquals("[inline]", fixture.surface.copySelectionToClipboardForTest())
        assertEquals(geometryBeforeSelection, fixture.geometry(fixture.inline.text, 1, 2))

        fixture.surface.cancelSelection()
        assertEquals(geometryBeforeSelection, fixture.geometry(fixture.inline.text, 1, 2))
        fixture.close()
      }
    }
  }

  @Test
  fun recycledRowsWithDuplicateMarkersHideHandlesWithoutDiscardingTheSelection() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      val fixture = scenario.mountAndWaitForIdle { it.mountTogether(it.first, it.second, it.last) }
      val target = holdLongPressSelection(scenario, fixture, utf16Offset = 5)
      releaseLongPressSelection(scenario, fixture, target)
      scenario.onActivity {
        val surface = fixture.surface
        val selected = requireNotNull(surface.selectionSnapshotForTest())
        val before = requireNotNull(surface.overlayHandlesForTest().first)
        fixture.second.root.setTag(R.id.view_tag_native_id, "native-first")
        fixture.last.root.setTag(R.id.view_tag_native_id, "native-first")
        surface.onPreDraw()
        assertEquals(null to null, surface.overlayHandlesForTest())
        fixture.second.root.setTag(R.id.view_tag_native_id, "native-second")
        surface.onPreDraw()
        assertEquals(null to null, surface.overlayHandlesForTest())
        fixture.last.root.setTag(R.id.view_tag_native_id, "native-last")
        surface.onPreDraw()
        val after = requireNotNull(surface.overlayHandlesForTest().first)
        assertEquals(before.x, after.x, 0.5f)
        assertEquals(before.y, after.y, 0.5f)
        assertEquals(selected, surface.selectionSnapshotForTest())
        fixture.close()
      }
    }
  }

  @Test
  fun stablePreDrawReusesOwnerAlignmentUntilTheTextLayoutChanges() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var target: Pair<Float, Float>
      val fixture = scenario.mountAndWaitForIdle()

      scenario.onActivity {
        target = fixture.pointInText(fixture.first.text, utf16Offset = 5)
        fixture.send(MotionEvent.ACTION_DOWN, target.first, target.second, fixture.gestureDownTime)
      }
      Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      var stableBuildCount = 0
      scenario.onActivity {
        fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
        stableBuildCount = fixture.surface.alignmentBuildCountForTest()
        fixture.surface.commitProps()
        assertEquals(stableBuildCount, fixture.surface.alignmentBuildCountForTest())
        repeat(120) { fixture.surface.onPreDraw() }
        assertEquals(stableBuildCount, fixture.surface.alignmentBuildCountForTest())
        fixture.first.text.text = SpannableString("one two")
      }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      scenario.onActivity {
        fixture.surface.onPreDraw()
        val reboundBuildCount = fixture.surface.alignmentBuildCountForTest()
        val selected = requireNotNull(fixture.surface.selectionSnapshotForTest())
        val expected = fixture.expectedHandleHotspot(fixture.first.text, selected.end.utf16Offset)
        val handle = requireNotNull(fixture.surface.overlayHandlesForTest().second)
        assertEquals(expected.first, handle.x, 2f)
        assertEquals(expected.second, handle.y, 2f)
        repeat(120) { fixture.surface.onPreDraw() }
        assertEquals(reboundBuildCount, fixture.surface.alignmentBuildCountForTest())
        fixture.close()
      }
    }
  }

  private fun selectFirstWord(
    scenario: ActivityScenario<ForumSelectionTestActivity>,
    fixture: DrawTimeScrollFixture,
    onSelected: () -> Unit
  ) {
    lateinit var target: Pair<Float, Float>
    var downTime = 0L
    scenario.onActivity {
      fixture.reset()
      target = fixture.selectionTarget()
      downTime = SystemClock.uptimeMillis()
      fixture.send(MotionEvent.ACTION_DOWN, target.first, target.second, downTime)
    }
    Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
    scenario.onActivity {
      fixture.send(MotionEvent.ACTION_UP, target.first, target.second, downTime)
      assertTrue(fixture.surface.interactionStateForTest().active)
      onSelected()
    }
  }

  @Test
  fun edgeDragDispatchesDpForTheActiveGestureUntilDocumentOrScrollBoundary() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: DrawTimeScrollFixture
      scenario.onActivity { activity -> fixture = DrawTimeScrollFixture(activity) }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      selectFirstWord(scenario, fixture) {
        val surface = fixture.surface
        fun dragUp(start: Boolean = false, atScrollTop: Boolean = false): Int {
          surface.onPreDraw()
          val handles = surface.overlayHandlesForTest()
          val point = requireNotNull(if (start) handles.first else handles.second)
          val downTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, point.x, point.y, downTime)
          val drag = fixture.drags.last()
          assertEquals(true, drag["active"])
          assertEquals(surface.pendingRevision, drag["revision"])
          if (atScrollTop) fixture.scrollToTop()
          val x = if (start) 0f else point.x
          fixture.send(MotionEvent.ACTION_MOVE, x, 0f, downTime)
          surface.onPreDraw()
          fixture.send(MotionEvent.ACTION_UP, x, 0f, downTime)
          return drag.getValue("dragId") as Int
        }

        val dragId = dragUp()
        val frame = fixture.scrolls.single()
        assertEquals(surface.pendingRevision, frame["revision"])
        assertEquals(dragId, frame["dragId"])
        assertEquals(-28f, frame.getValue("delta") as Float, 0.01f)
        assertTrue(dragUp(start = true) > dragId)
        assertEquals(0, surface.selectionSnapshotForTest()?.start?.utf16Offset)
        assertEquals(1, fixture.scrolls.size)
        dragUp(atScrollTop = true)
        assertEquals(1, fixture.scrolls.size)
        fixture.close()
      }
    }
  }

  @Test
  fun selectedHighlightUsesCurrentScrollViewGeometryInTheSameDraw() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: DrawTimeScrollFixture
      scenario.onActivity { activity -> fixture = DrawTimeScrollFixture(activity) }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      for (delta in listOf(fixture.scrollStepPx, -fixture.scrollStepPx)) {
        selectFirstWord(scenario, fixture) { fixture.assertVerticalScrollFrame(delta) }
      }
      scenario.onActivity { fixture.close() }
    }
  }

  @Test
  fun selectedHighlightFollowsTextInsideNestedHorizontalScrollViewInTheSameDraw() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: DrawTimeScrollFixture
      scenario.onActivity { activity -> fixture = DrawTimeScrollFixture(activity) }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()

      for (delta in listOf(fixture.scrollStepPx, -fixture.scrollStepPx)) {
        lateinit var target: Pair<Float, Float>
        var downTime = 0L
        scenario.onActivity {
          fixture.resetForHorizontalSelection()
          target = fixture.horizontalSelectionTarget()
          downTime = SystemClock.uptimeMillis()
          fixture.send(MotionEvent.ACTION_DOWN, target.first, target.second, downTime)
        }
        Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()

        scenario.onActivity {
          fixture.send(MotionEvent.ACTION_UP, target.first, target.second, downTime)
          assertEquals("code", fixture.surface.selectionSnapshotForTest()?.start?.rowKey)
          fixture.assertHorizontalScrollFrame(delta)
        }
      }
      scenario.onActivity { fixture.close() }
    }
  }

  @Test
  fun recycledTextViewUsesItsReboundSelectedRangeOnFirstDraw() {
    ActivityScenario.launch(ForumSelectionTestActivity::class.java).use { scenario ->
      lateinit var fixture: DrawTimeScrollFixture
      scenario.onActivity { activity -> fixture = DrawTimeScrollFixture(activity) }
      InstrumentationRegistry.getInstrumentation().waitForIdleSync()
      selectFirstWord(scenario, fixture) {
        fixture.extendSelectionToInlineEnd()
        fixture.assertReboundFirstDraw()
      }
      scenario.onActivity { fixture.close() }
    }
  }

  private class DrawTimeScrollFixture(val activity: Activity) {
    private val density = activity.resources.displayMetrics.density
    private val reactContext = SelectionTestReactContext(activity.applicationContext).apply { onHostResume(activity) }

    val drags = mutableListOf<Map<String, Any>>()
    val scrolls = mutableListOf<Map<String, Any>>()
    val surface = object : ForumContentSelectionView(reactContext, selectionTestAppContext(reactContext)) {
      override val onSelectionDragChange = ViewEventCallback<Map<String, Any>> { drags.add(it) }
      override val onAutoScroll = ViewEventCallback<Map<String, Any>> { scrolls.add(it) }
    }.apply {
      setBackgroundColor(Color.WHITE)
      systemActionLoaderForTest = { _, _ -> emptyList() }
    }
    val scrollStepPx = (56f * density).roundToInt()
    private val initialScrollY = (160f * density).roundToInt()
    private val horizontalInitialScrollX = (140f * density).roundToInt()
    private val plainTop = (300f * density).roundToInt()
    private val inlineTop = (700f * density).roundToInt()
    private val codeTop = (1_100f * density).roundToInt()
    private val content = FrameLayout(reactContext).apply {
      setBackgroundColor(Color.WHITE)
      layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        max(activity.resources.displayMetrics.heightPixels * 4, (1_500f * density).roundToInt())
      )
    }
    private val scrollView = DrawTimeScrollView(reactContext).apply {
      setBackgroundColor(Color.WHITE)
      isVerticalScrollBarEnabled = false
      overScrollMode = View.OVER_SCROLL_NEVER
      isFillViewport = false
      addView(content)
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    }
    private val selectedText = textView(DRAW_PLAIN_TEXT)
    private val inlineText = textView(inlineSpannable()).apply {
      minWidth = activity.resources.displayMetrics.widthPixels * 2
    }
    private val codeText = textView(DRAW_CODE_TEXT).apply {
      minWidth = activity.resources.displayMetrics.widthPixels * 2
      typeface = android.graphics.Typeface.MONOSPACE
    }
    private val inlineScroller = horizontalScroller(inlineText)
    private val codeScroller = DrawTimeHorizontalScrollView(reactContext).apply {
      configureHorizontalScroller(codeText)
    }
    private lateinit var plainRoot: FrameLayout
    private lateinit var inlineRoot: FrameLayout

    init {
      plainRoot = addAbsoluteRow("draw-native-plain", plainTop, selectedText)
      inlineRoot = addAbsoluteRow(
        "draw-native-inline",
        inlineTop,
        inlineScroller
      )
      addAbsoluteRow(
        "draw-native-code",
        codeTop,
        codeScroller
      )
      surface.addView(scrollView, 0)
      surface.pendingRevision = "draw-time-scroll-v1"
      surface.pendingRows = listOf(
        ForumSelectionRowDefinition(
          "draw-doc",
          "plain",
          "draw-native-plain",
          textToken(DRAW_PLAIN_TEXT, "\n")
        ),
        ForumSelectionRowDefinition("draw-doc", "inline", "draw-native-inline", inlineToken()),
        ForumSelectionRowDefinition(
          "draw-doc",
          "code",
          "draw-native-code",
          textToken(DRAW_CODE_TEXT, "")
        )
      )
      surface.commitProps()
      activity.setContentView(
        surface,
        ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
      )
    }

    fun reset() {
      surface.cancelSelection()
      scrollView.scrollTo(0, initialScrollY)
    }

    fun scrollToTop() = scrollView.scrollTo(0, 0)

    fun selectionTarget(): Pair<Float, Float> = pointInText(selectedText, utf16Offset = 4)

    fun resetForHorizontalSelection() {
      surface.cancelSelection()
      scrollView.scrollTo(0, codeTop - initialScrollY)
      codeScroller.scrollTo(horizontalInitialScrollX, 0)
    }

    fun horizontalSelectionTarget(): Pair<Float, Float> =
      pointInText(codeText, utf16Offset = DRAW_CODE_TEXT.indexOf("mark") + 2)

    fun send(action: Int, x: Float, y: Float, downTime: Long) =
      surface.dispatchSyntheticTouch(action, x, y, downTime)

    fun assertVerticalScrollFrame(deltaY: Int) {
      val selection = requireNotNull(surface.selectionSnapshotForTest())
      surface.onPreDraw()
      val beforeBounds = selectedInteriorBounds(selection)
      val beforeHandle = requireNotNull(surface.overlayHandlesForTest().second)
      val geometryBefore = layoutGeometry()
      val scrollBefore = scrollView.scrollY

      scrollView.scrollDuringNextDrawBy(deltaY)
      val selectedFrame = drawFrame()
      val scrollDelta = scrollView.scrollY - scrollBefore
      val currentBounds = selectedInteriorBounds(selection)
      val geometryAfter = layoutGeometry()
      check(!Rect.intersects(beforeBounds, currentBounds))

      surface.cancelSelection()
      val cleanFrame = drawFrame()
      val cleanBounds = selectedInteriorBounds(selection)
      val currentChangedPixels = differenceCount(selectedFrame, cleanFrame, currentBounds)
      val staleChangedPixels = differenceCount(selectedFrame, cleanFrame, beforeBounds)
      val currentHandlePixels = differenceCount(
        selectedFrame,
        cleanFrame,
        handleBodyBounds(beforeHandle.x, beforeHandle.y - scrollDelta)
      )
      val staleHandlePixels = differenceCount(
        selectedFrame,
        cleanFrame,
        handleBodyBounds(beforeHandle.x, beforeHandle.y)
      )
      val currentSample = pixelPair(selectedFrame, cleanFrame, currentBounds)
      val staleSample = pixelPair(selectedFrame, cleanFrame, beforeBounds)
      val requiredCurrentPixels = max(1, currentBounds.width() * currentBounds.height() / 3)
      selectedFrame.recycle()
      cleanFrame.recycle()

      assertEquals(deltaY, scrollDelta)
      assertEquals(geometryBefore, geometryAfter)
      assertEquals((beforeBounds.top - deltaY).toFloat(), currentBounds.top.toFloat(), 2f)
      assertTrue("highlight pixels $currentChangedPixels < $requiredCurrentPixels", currentChangedPixels >= requiredCurrentPixels)
      assertTrue("stale highlight pixels $staleChangedPixels", staleChangedPixels <= 2)
      assertTrue("missing handle after scrolling $scrollDelta px", currentHandlePixels > 0)
      assertTrue("stale handle pixels $staleHandlePixels", staleHandlePixels <= 2)
      assertEquals(currentBounds, cleanBounds)
      assertTrue("highlight centre missing", currentSample.first != currentSample.second)
      assertEquals(staleSample.first, staleSample.second)
    }

    private fun handleBodyBounds(x: Float, y: Float): Rect {
      val horizontalRadius = (24f * density).roundToInt()
      val verticalExtent = (32f * density).roundToInt()
      return Rect(
        x.roundToInt() - horizontalRadius,
        y.roundToInt() + 1,
        x.roundToInt() + horizontalRadius + 1,
        y.roundToInt() + verticalExtent + 1
      )
    }

    fun assertHorizontalScrollFrame(deltaX: Int) {
      val selection = requireNotNull(surface.selectionSnapshotForTest())
      check(selection.start.rowKey == "code" && selection.end.rowKey == "code")
      surface.onPreDraw()
      val beforeBounds = selectedInteriorBounds(codeText, selection.start.utf16Offset, selection.end.utf16Offset)
      val beforeHandles = surface.overlayHandlesForTest().let { listOfNotNull(it.first, it.second) }
      check(beforeHandles.size == 2)
      val geometryBefore = layoutGeometry()
      val scrollBefore = codeScroller.scrollX

      codeScroller.scrollDuringNextDrawBy(deltaX)
      val selectedFrame = drawFrame()
      val scrollDelta = codeScroller.scrollX - scrollBefore
      val currentBounds = selectedInteriorBounds(codeText, selection.start.utf16Offset, selection.end.utf16Offset)
      val geometryAfter = layoutGeometry()
      check(!Rect.intersects(beforeBounds, currentBounds))

      surface.cancelSelection()
      val cleanFrame = drawFrame()
      val currentChangedPixels = differenceCount(selectedFrame, cleanFrame, currentBounds)
      val staleChangedPixels = differenceCount(selectedFrame, cleanFrame, beforeBounds)
      val currentHandleBounds = beforeHandles.map { handle ->
        handleBodyBounds(handle.x - scrollDelta, handle.y)
      }
      val currentHandlePixels = currentHandleBounds.sumOf { bounds ->
        differenceCount(selectedFrame, cleanFrame, bounds)
      }
      val staleHandlePixels = beforeHandles.sumOf { handle ->
        differenceCountExcluding(
          selectedFrame,
          cleanFrame,
          handleBodyBounds(handle.x, handle.y),
          currentHandleBounds
        )
      }
      val requiredCurrentPixels = max(1, currentBounds.width() * currentBounds.height() / 3)
      selectedFrame.recycle()
      cleanFrame.recycle()

      assertEquals(deltaX, scrollDelta)
      assertEquals(geometryBefore, geometryAfter)
      assertEquals((beforeBounds.left - deltaX).toFloat(), currentBounds.left.toFloat(), 2f)
      assertTrue("highlight pixels $currentChangedPixels < $requiredCurrentPixels", currentChangedPixels >= requiredCurrentPixels)
      assertTrue("stale highlight pixels $staleChangedPixels", staleChangedPixels <= 2)
      assertTrue("missing handle after scrolling $scrollDelta px", currentHandlePixels > 0)
      assertTrue("stale handle pixels $staleHandlePixels", staleHandlePixels <= 2)
    }

    fun extendSelectionToInlineEnd() {
      surface.onPreDraw()
      val endHandle = requireNotNull(surface.overlayHandlesForTest().second)
      val target = pointInText(inlineText, utf16Offset = inlineText.text.length)
      val downTime = SystemClock.uptimeMillis()
      send(MotionEvent.ACTION_DOWN, endHandle.x, endHandle.y, downTime)
      send(MotionEvent.ACTION_MOVE, target.first, target.second, downTime)
      send(MotionEvent.ACTION_UP, target.first, target.second, downTime)
      val selection = requireNotNull(surface.selectionSnapshotForTest())
      check(selection.start.rowKey == "plain" && selection.end.rowKey == "inline")
    }

    fun assertReboundFirstDraw() {
      val selection = requireNotNull(surface.selectionSnapshotForTest())
      surface.onPreDraw()
      val oldLocalBounds = selectionPathBounds(selectedText, selection.start.utf16Offset, selectedText.text.length)

      content.removeView(inlineRoot)
      content.removeView(plainRoot)
      selectedText.text = inlineSpannable()
      selectedText.minWidth = activity.resources.displayMetrics.widthPixels * 2
      plainRoot.setTag(R.id.view_tag_native_id, "draw-native-inline")
      content.addView(
        plainRoot,
        FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, (150f * density).roundToInt()).apply {
          topMargin = inlineTop
        }
      )
      measureAndLayoutSurface()
      surface.onPreDraw()

      val reboundSelection = requireNotNull(surface.selectionSnapshotForTest())
      check(reboundSelection.end.rowKey == "inline")
      val mapping = forumTextLayoutMapping(selectedText, "AB") as ForumTextLayoutMapping.Ready
      val currentStart = mapping.offsets.layoutOffset(0, ForumSelectionAffinity.Downstream)
      val currentEnd = mapping.offsets.layoutOffset(reboundSelection.end.utf16Offset, reboundSelection.end.affinity)
      val currentRawBounds = localBoundsInSurface(
        selectedText,
        selectionPathBounds(selectedText, currentStart, currentEnd)
      )
      val currentBounds = selectedInteriorBounds(selectedText, currentStart, currentEnd)
      val oldBoundsAtNewOwner = localBoundsInSurface(selectedText, oldLocalBounds)
      val staleMargin = max(2, (8f * density).roundToInt())
      val staleProbe = Rect(
        currentRawBounds.right + staleMargin,
        max(currentRawBounds.top, oldBoundsAtNewOwner.top),
        oldBoundsAtNewOwner.right - staleMargin,
        minOf(currentRawBounds.bottom, oldBoundsAtNewOwner.bottom)
      )
      check(staleProbe.width() > 0 && staleProbe.height() > 0)

      val selectedFrame = drawFrame()
      surface.cancelSelection()
      val cleanFrame = drawFrame()
      val currentChangedPixels = differenceCount(selectedFrame, cleanFrame, currentBounds)
      val staleChangedPixels = differenceCount(selectedFrame, cleanFrame, staleProbe)
      val requiredCurrentPixels = max(1, currentBounds.width() * currentBounds.height() / 3)
      selectedFrame.recycle()
      cleanFrame.recycle()

      assertEquals("A0B", selectedText.text.toString())
      assertTrue("missing rebound highlight", currentChangedPixels >= requiredCurrentPixels)
      assertTrue("stale owner pixels $staleChangedPixels", staleChangedPixels <= 2)
    }

    fun close() = closeSelectionFixture(surface, reactContext, activity)

    private fun addAbsoluteRow(nativeId: String, top: Int, child: View): FrameLayout {
      val height = (150f * density).roundToInt()
      val root = FrameLayout(reactContext).apply {
        setTag(R.id.view_tag_native_id, nativeId)
        setBackgroundColor(Color.WHITE)
        addView(
          child,
          FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
          )
        )
      }
      content.addView(
        root,
        FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, height).apply {
          topMargin = top
        }
      )
      return root
    }

    private fun horizontalScroller(child: TextView): HorizontalScrollView =
      HorizontalScrollView(reactContext).apply {
        configureHorizontalScroller(child)
      }

    private fun HorizontalScrollView.configureHorizontalScroller(child: TextView) {
      setBackgroundColor(Color.WHITE)
      isHorizontalScrollBarEnabled = false
      overScrollMode = View.OVER_SCROLL_NEVER
      addView(
        child,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.MATCH_PARENT
        )
      )
    }

    private fun textView(value: CharSequence): TextView = TextView(reactContext).apply {
      text = value
      setTextIsSelectable(false)
      setTextColor(Color.BLACK)
      setBackgroundColor(Color.WHITE)
      includeFontPadding = false
      textSize = 18f
      setPadding((16f * density).roundToInt(), (12f * density).roundToInt(), 16, 12)
    }

    private fun inlineSpannable(): SpannableString = SpannableString("A0B").also {
      it.setSpan(
        FixedReplacementSpan((24f * density).roundToInt()),
        1,
        2,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
      )
    }

    private fun pointInText(textView: TextView, utf16Offset: Int): Pair<Float, Float> =
      surface.pointInTextView(textView, utf16Offset, includeScroll = true, useMidLine = false)

    private fun selectedInteriorBounds(selection: ForumSelectionRange): Rect {
      check(selection.start.rowKey == "plain" && selection.end.rowKey == "plain")
      val start = minOf(selection.start.utf16Offset, selection.end.utf16Offset)
      val end = maxOf(selection.start.utf16Offset, selection.end.utf16Offset)
      return selectedInteriorBounds(selectedText, start, end)
    }

    private fun selectedInteriorBounds(textView: TextView, start: Int, end: Int): Rect {
      val bounds = localBoundsInSurface(textView, selectionPathBounds(textView, start, end))
      bounds.inset(max(2, bounds.width() / 4), max(1, bounds.height() / 4))
      check(bounds.width() > 0 && bounds.height() > 0)
      return bounds
    }

    private fun selectionPathBounds(textView: TextView, start: Int, end: Int): RectF {
      val layout = requireNotNull(textView.layout)
      val path = Path()
      layout.getSelectionPath(start.coerceIn(0, layout.text.length), end.coerceIn(0, layout.text.length), path)
      val pathBounds = RectF()
      path.computeBounds(pathBounds, true)
      pathBounds.offset(textView.totalPaddingLeft.toFloat(), textView.totalPaddingTop.toFloat())
      return pathBounds
    }

    private fun localBoundsInSurface(textView: TextView, localBounds: RectF): Rect {
      val viewLocation = IntArray(2)
      val surfaceLocation = IntArray(2)
      textView.getLocationOnScreen(viewLocation)
      surface.getLocationOnScreen(surfaceLocation)
      val originX = viewLocation[0] - surfaceLocation[0] - textView.scrollX
      val originY = viewLocation[1] - surfaceLocation[1] - textView.scrollY
      return Rect(
        floor(originX + localBounds.left).toInt(),
        floor(originY + localBounds.top).toInt(),
        ceil(originX + localBounds.right).toInt(),
        ceil(originY + localBounds.bottom).toInt()
      )
    }

    private fun measureAndLayoutSurface() {
      val width = surface.width
      val height = surface.height
      check(width > 0 && height > 0)
      surface.measure(
        View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
        View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY)
      )
      surface.layout(surface.left, surface.top, surface.left + width, surface.top + height)
    }

    private fun layoutGeometry(): List<TextLayoutGeometry> = listOf(
      selectedText.geometryAt(0, 1),
      inlineText.geometryAt(1, 2),
      codeText.geometryAt(0, 1)
    )

    private fun TextView.geometryAt(spanStart: Int, spanEnd: Int): TextLayoutGeometry {
      val layout = requireNotNull(layout)
      return TextLayoutGeometry(
        width = width,
        height = height,
        baseline = baseline,
        lineCount = layout.lineCount,
        spanStartX = layout.getPrimaryHorizontal(spanStart),
        spanEndX = layout.getPrimaryHorizontal(spanEnd)
      )
    }

    private fun drawFrame(): Bitmap {
      check(surface.width > 0 && surface.height > 0)
      return Bitmap.createBitmap(surface.width, surface.height, Bitmap.Config.ARGB_8888).also {
        surface.draw(Canvas(it))
      }
    }

    private fun differenceCount(firstBitmap: Bitmap, secondBitmap: Bitmap, bounds: Rect): Int {
      assertEquals(firstBitmap.width, secondBitmap.width)
      assertEquals(firstBitmap.height, secondBitmap.height)
      val clipped = Rect(bounds).apply {
        intersect(0, 0, firstBitmap.width, firstBitmap.height)
      }
      return countPixelDifferences(firstBitmap, secondBitmap, clipped)
    }

    private fun differenceCountExcluding(
      firstBitmap: Bitmap,
      secondBitmap: Bitmap,
      bounds: Rect,
      excludedBounds: List<Rect>
    ): Int {
      val clipped = Rect(bounds).apply { intersect(0, 0, firstBitmap.width, firstBitmap.height) }
      var count = 0
      for (y in clipped.top until clipped.bottom) {
        for (x in clipped.left until clipped.right) {
          if (
            excludedBounds.none { it.contains(x, y) } &&
            firstBitmap.getPixel(x, y) != secondBitmap.getPixel(x, y)
          ) {
            count += 1
          }
        }
      }
      return count
    }

    private fun pixelPair(firstBitmap: Bitmap, secondBitmap: Bitmap, bounds: Rect): Pair<Int, Int> =
      firstBitmap.getPixel(bounds.centerX(), bounds.centerY()) to
        secondBitmap.getPixel(bounds.centerX(), bounds.centerY())
  }

  private class DrawTimeScrollView(context: Context) : ScrollView(context) {
    private var pendingDrawScrollY: Int? = null

    fun scrollDuringNextDrawBy(deltaY: Int) {
      pendingDrawScrollY = scrollY + deltaY
    }

    override fun computeScroll() {
      super.computeScroll()
      pendingDrawScrollY?.let {
        pendingDrawScrollY = null
        scrollTo(scrollX, it)
      }
    }
  }

  private class DrawTimeHorizontalScrollView(context: Context) : HorizontalScrollView(context) {
    private var pendingDrawScrollX: Int? = null

    fun scrollDuringNextDrawBy(deltaX: Int) {
      pendingDrawScrollX = scrollX + deltaX
    }

    override fun computeScroll() {
      super.computeScroll()
      pendingDrawScrollX?.let {
        pendingDrawScrollX = null
        scrollTo(it, scrollY)
      }
    }
  }

  private data class TextLayoutGeometry(
    val width: Int,
    val height: Int,
    val baseline: Int,
    val lineCount: Int,
    val spanStartX: Float,
    val spanEndX: Float
  )

  private fun captureCommittedWindow(scenario: ActivityScenario<ForumSelectionTestActivity>): Bitmap {
    val copied = CountDownLatch(1)
    var result = PixelCopy.ERROR_UNKNOWN
    lateinit var bitmap: Bitmap
    scenario.onActivity { activity ->
      val window = activity.window
      val root = window.decorView
      assertTrue(root.isHardwareAccelerated)
      bitmap = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
      root.viewTreeObserver.registerFrameCommitCallback {
        PixelCopy.request(window, bitmap, { status ->
          result = status
          copied.countDown()
        }, Handler(Looper.getMainLooper()))
      }
      root.postInvalidateOnAnimation()
    }
    assertTrue("Window frame commit and PixelCopy must complete", copied.await(5, TimeUnit.SECONDS))
    assertEquals(PixelCopy.SUCCESS, result)
    return bitmap
  }

  private fun ActivityScenario<ForumSelectionTestActivity>.mountAndWaitForIdle(
    configure: (SurfaceFixture) -> Unit = {}
  ): SurfaceFixture {
    lateinit var fixture: SurfaceFixture
    onActivity { activity ->
      fixture = SurfaceFixture(activity)
      configure(fixture)
    }
    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
    return fixture
  }

  private fun holdLongPressSelection(
    scenario: ActivityScenario<ForumSelectionTestActivity>,
    fixture: SurfaceFixture,
    utf16Offset: Int = 1
  ): Pair<Float, Float> {
    lateinit var target: Pair<Float, Float>
    scenario.onActivity {
      target = fixture.pointInText(fixture.first.text, utf16Offset)
      fixture.gestureDownTime = SystemClock.uptimeMillis()
      fixture.send(MotionEvent.ACTION_DOWN, target.first, target.second, fixture.gestureDownTime)
    }
    Thread.sleep(ViewConfiguration.getLongPressTimeout().toLong() + 120L)
    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
    return target
  }

  private fun releaseLongPressSelection(
    scenario: ActivityScenario<ForumSelectionTestActivity>,
    fixture: SurfaceFixture,
    target: Pair<Float, Float>
  ) {
    scenario.onActivity {
      fixture.send(MotionEvent.ACTION_UP, target.first, target.second, fixture.gestureDownTime)
    }
    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
  }

  private class SurfaceFixture(val activity: Activity) {
    private val reactContext = SelectionTestReactContext(activity.applicationContext).apply { onHostResume(activity) }
    private lateinit var modeCallback: ActionMode.Callback
    lateinit var mode: ActionMode
      private set
    val surface = object : ForumContentSelectionView(reactContext, selectionTestAppContext(reactContext)) {
      override fun startActionMode(callback: ActionMode.Callback, type: Int): ActionMode? {
        modeCallback = callback
        return super.startActionMode(callback, type)?.also { mode = it }
      }
    }.apply {
      systemActionLoaderForTest = { _, _ -> emptyList() }
    }

    // Android exposes the display policy only as a setter. Replay creation on a
    // separate Menu using the callback the real selection handed to the platform.
    fun fixedDisplayPolicies(): Map<Int, Int> {
      val policies = mutableMapOf<Int, Int>()
      val menu = PopupMenu(activity, surface).menu
      val recording = object : Menu by menu {
        private fun observe(item: MenuItem) = object : MenuItem by item {
          override fun setShowAsAction(actionEnum: Int) { policies[item.itemId] = actionEnum }
          override fun setShowAsActionFlags(actionEnum: Int): MenuItem {
            setShowAsAction(actionEnum)
            return this
          }
        }

        override fun add(groupId: Int, itemId: Int, order: Int, title: CharSequence?) =
          observe(menu.add(groupId, itemId, order, title))

        override fun add(groupId: Int, itemId: Int, order: Int, titleRes: Int) =
          observe(menu.add(groupId, itemId, order, titleRes))
      }
      assertTrue(modeCallback.onCreateActionMode(mode, recording))
      return policies
    }

    private val mountedWindow = LinearLayout(reactContext).apply {
      orientation = LinearLayout.VERTICAL
      clipChildren = false
      clipToPadding = false
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    }
    val first = textCell("native-first", "one two")
    val media = mediaCell("native-media")
    val second = textCell("native-second", "beta")
    val last = textCell("native-last", "gamma")
    val inline = inlineCell("native-inline")
    val reply = textCell("unregistered-reply", "reply text")
    var gestureDownTime = SystemClock.uptimeMillis()

    init {
      mountOnly(first)
      surface.addView(mountedWindow, 0)
      surface.pendingRevision = "revision-1"
      surface.pendingRows = listOf(
        ForumSelectionRowDefinition("doc", "first", "native-first", textToken("one two", "\n")),
        ForumSelectionRowDefinition("doc", "media", "native-media", mediaToken("[sticker]\n")),
        ForumSelectionRowDefinition("doc", "second", "native-second", textToken("beta", "\n")),
        ForumSelectionRowDefinition("doc", "last", "native-last", textToken("gamma", "")),
        ForumSelectionRowDefinition("doc", "inline", "native-inline", inlineToken())
      )
      surface.commitProps()
      activity.setContentView(
        surface,
        ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
      )
    }

    fun mountOnly(cell: Cell) {
      mountRoot(cell.root)
    }

    fun mountRoot(root: View) {
      mountedWindow.removeAllViews()
      root.layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      mountedWindow.addView(root)
    }

    fun mountTogether(vararg cells: Cell) {
      mountedWindow.removeAllViews()
      cells.forEach { cell ->
        cell.root.layoutParams = LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          0,
          1f
        )
        mountedWindow.addView(cell.root)
      }
    }

    fun mountAdjacentRows(firstCell: Cell, secondCell: Cell) {
      mountedWindow.removeAllViews()
      firstCell.root.layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      )
      secondCell.root.apply {
        setBackgroundColor(Color.WHITE)
        layoutParams = LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          (96f * activity.resources.displayMetrics.density).roundToInt()
        )
      }
      mountedWindow.addView(firstCell.root)
      mountedWindow.addView(secondCell.root)
    }

    fun pointInText(textView: TextView, utf16Offset: Int): Pair<Float, Float> =
      surface.pointInTextView(textView, utf16Offset, includeScroll = false, useMidLine = true)

    fun pointInLayout(textView: TextView, layoutOffset: Int, xNudge: Float = 0f): Pair<Float, Float> {
      val point = pointInText(textView, layoutOffset)
      return (point.first + xNudge) to point.second
    }

    fun expectedHandleHotspot(
      textView: TextView,
      utf16Offset: Int,
      useSecondaryHorizontal: Boolean = false
    ): Pair<Float, Float> {
      val layout = requireNotNull(textView.layout)
      val viewLocation = IntArray(2)
      val surfaceLocation = IntArray(2)
      textView.getLocationOnScreen(viewLocation)
      surface.getLocationOnScreen(surfaceLocation)
      val offset = utf16Offset.coerceIn(0, layout.text.length)
      val line = layout.getLineForOffset(offset)
      val horizontal = if (useSecondaryHorizontal) {
        layout.getSecondaryHorizontal(offset)
      } else {
        layout.getPrimaryHorizontal(offset)
      }
      return (
        viewLocation[0] - surfaceLocation[0] + textView.totalPaddingLeft - textView.scrollX +
          horizontal
        ) to (
        viewLocation[1] - surfaceLocation[1] + textView.totalPaddingTop - textView.scrollY +
          layout.legacyLineBottomWithoutSpacing(line)
        ).toFloat()
    }

    fun geometry(textView: TextView, spanStart: Int, spanEnd: Int): TextGeometry {
      val layout = requireNotNull(textView.layout)
      val location = IntArray(2)
      textView.getLocationOnScreen(location)
      return TextGeometry(
        left = location[0],
        top = location[1],
        width = textView.width,
        height = textView.height,
        baseline = textView.baseline,
        spanStartX = layout.getPrimaryHorizontal(spanStart),
        spanEndX = layout.getPrimaryHorizontal(spanEnd)
      )
    }

    fun send(action: Int, x: Float, y: Float, downTime: Long) =
      surface.dispatchSyntheticTouch(action, x, y, downTime)

    fun send(action: Int, downTime: Long, vararg pointers: Pair<Int, PointF>) {
      val properties = pointers.map { (pointerId, _) ->
        MotionEvent.PointerProperties().apply {
          id = pointerId
          toolType = MotionEvent.TOOL_TYPE_FINGER
        }
      }.toTypedArray()
      val coordinates = pointers.map { (_, point) ->
        MotionEvent.PointerCoords().apply {
          x = point.x
          y = point.y
          pressure = 1f
          size = 1f
        }
      }.toTypedArray()
      val event = MotionEvent.obtain(
        downTime, SystemClock.uptimeMillis(), action, pointers.size, properties, coordinates,
        0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0
      )
      try {
        surface.dispatchTouchEvent(event)
      } finally {
        event.recycle()
      }
    }

    fun tap(target: Pair<Float, Float>) {
      val downTime = SystemClock.uptimeMillis()
      send(MotionEvent.ACTION_DOWN, target.first, target.second, downTime)
      send(MotionEvent.ACTION_UP, target.first, target.second, downTime)
    }

    fun installSecondLink(onClick: () -> Unit) {
      second.text.text = SpannableString("beta").also { text ->
        text.setSpan(
          object : ClickableSpan() {
            override fun onClick(widget: View) = onClick()
          },
          0,
          4,
          Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
        )
      }
      second.text.setTextIsSelectable(false)
      second.text.movementMethod = LinkMovementMethod.getInstance()
    }

    fun configureFirstText(value: String, textDirection: Int, layoutDirection: Int) {
      surface.cancelSelection()
      first.text.text = value
      first.text.textDirection = textDirection
      first.text.layoutDirection = layoutDirection
      surface.pendingRevision = "revision-first-text"
      surface.pendingRows = listOf(
        ForumSelectionRowDefinition("doc", "first", "native-first", textToken(value, "\n")),
        ForumSelectionRowDefinition("doc", "media", "native-media", mediaToken("[sticker]\n")),
        ForumSelectionRowDefinition("doc", "second", "native-second", textToken("beta", "\n")),
        ForumSelectionRowDefinition("doc", "last", "native-last", textToken("gamma", "")),
        ForumSelectionRowDefinition("doc", "inline", "native-inline", inlineToken())
      )
      surface.commitProps()
    }

    fun translateMountedWindow(translationY: Float) {
      mountedWindow.translationY = translationY
    }

    fun handleBodyProbe(): HandleBodyProbe {
      val handles = surface.overlayHandlesForTest().let { listOfNotNull(it.first, it.second) }
      check(handles.isNotEmpty())
      val surfaceLocation = IntArray(2).also(surface::getLocationInWindow)
      return HandleBodyProbe(
        handles.map { PointF(surfaceLocation[0] + it.x, surfaceLocation[1] + it.y) },
        activity.resources.displayMetrics.density
      )
    }

    fun platformHandleGeometry(hotspotQuarter: Int): PlatformHandleGeometry {
      val layout = requireNotNull(first.text.layout)
      val contentPoint = PointF(
        first.text.totalPaddingLeft + layout.getPrimaryHorizontal(0),
        (first.text.totalPaddingTop + layout.legacyLineBottomWithoutSpacing(0)).toFloat()
      )
      val platformDrawable = RecordingHandleDrawable(width = 40, height = 24)
      ForumSelectionPlatformHandleDrawable(
        sourceView = first.text,
        overlayHost = mountedWindow,
        platformDrawable = platformDrawable,
        hotspotQuarter = hotspotQuarter
      ).apply {
        update(contentPoint)
        draw(Canvas())
      }
      val sourceLocation = IntArray(2).also(first.text::getLocationOnScreen)
      val hostLocation = IntArray(2).also(mountedWindow::getLocationOnScreen)
      return PlatformHandleGeometry(
        hotspot = PointF(
          sourceLocation[0] - hostLocation[0] + mountedWindow.scrollX + contentPoint.x - first.text.scrollX,
          sourceLocation[1] - hostLocation[1] + mountedWindow.scrollY + contentPoint.y - first.text.scrollY
        ),
        bounds = requireNotNull(platformDrawable.drawnBounds)
      )
    }

    fun drawView(view: View): Bitmap {
      val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
      view.draw(Canvas(bitmap))
      return bitmap
    }

    fun drawViewport(): Bitmap = drawView(mountedWindow)

    fun drawFirstTextLine(view: TextView): Bitmap {
      val layout = requireNotNull(view.layout)
      val width = ceil(layout.getLineRight(0).toDouble()).toInt()
      val image = Bitmap.createBitmap(width, layout.getLineBottom(0), Bitmap.Config.ARGB_8888)
      val canvas = Canvas(image)
      canvas.translate(-view.totalPaddingLeft.toFloat(), -view.totalPaddingTop.toFloat())
      view.draw(canvas)
      return image
    }

    fun changedPixelsBelowTextLine(first: Bitmap, second: Bitmap, textView: TextView): Int {
      val layout = requireNotNull(textView.layout)
      val top = (
        textView.top + textView.totalPaddingTop - textView.scrollY +
          layout.legacyLineBottomWithoutSpacing(0) + 1
        ).coerceAtMost(first.height)
      val bottom = (
        top + (32f * activity.resources.displayMetrics.density).roundToInt()
        ).coerceAtMost(first.height)
      return countPixelDifferences(first, second, Rect(0, top, first.width, bottom))
    }

    fun close() = closeSelectionFixture(surface, reactContext, activity)

    private fun textCell(nativeId: String, value: CharSequence): Cell {
      val text = TextView(reactContext).apply {
        this.text = value
        setTextIsSelectable(true)
        layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT
        )
      }
      return Cell(
        FrameLayout(reactContext).apply {
          clipChildren = false
          clipToPadding = false
          setTag(R.id.view_tag_native_id, nativeId)
          addView(text)
        },
        text
      )
    }

    private fun mediaCell(nativeId: String): Cell = textCell(
      nativeId,
      SpannableString("0").also {
        it.setSpan(FixedReplacementSpan(24), 0, 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
    )

    private fun inlineCell(nativeId: String): Cell = textCell(
      nativeId,
      SpannableString("A0B").also {
        it.setSpan(FixedReplacementSpan(24), 1, 2, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
    )

  }

  private data class HandleBodyProbe(val handles: List<PointF>, val density: Float) {
    fun assertBothHandlesVisible(selected: Bitmap, clean: Bitmap) {
      check(selected.width == clean.width && selected.height == clean.height)
      val horizontalRadius = (24f * density).roundToInt()
      val verticalExtent = (32f * density).roundToInt()
      assertEquals(2, handles.size)
      handles.forEach { handle ->
        val left = (handle.x.roundToInt() - horizontalRadius).coerceAtLeast(0)
        val right = (handle.x.roundToInt() + horizontalRadius).coerceAtMost(selected.width - 1)
        val top = (handle.y.roundToInt() + 1).coerceAtLeast(0)
        val bottom = (handle.y.roundToInt() + verticalExtent).coerceAtMost(selected.height - 1)
        val bounds = Rect(left, top, right + 1, bottom + 1)
        assertTrue("Missing handle below the text at $handle", countPixelDifferences(selected, clean, bounds) > 0)
      }
    }
  }

  private data class PlatformHandleGeometry(val hotspot: PointF, val bounds: Rect)

  private class RecordingHandleDrawable(
    private val width: Int,
    private val height: Int
  ) : Drawable() {
    var drawnBounds: Rect? = null

    override fun getIntrinsicWidth(): Int = width

    override fun getIntrinsicHeight(): Int = height

    override fun draw(canvas: Canvas) {
      drawnBounds = Rect(bounds)
    }

    override fun setAlpha(alpha: Int) = Unit

    override fun setColorFilter(colorFilter: android.graphics.ColorFilter?) = Unit

    @Deprecated("Deprecated in the Android Drawable API")
    override fun getOpacity(): Int = android.graphics.PixelFormat.TRANSLUCENT
  }

  private data class Cell(val root: FrameLayout, val text: TextView)

  private fun recordingSystemAction(
    key: String,
    title: String,
    selectedText: String,
    invocations: MutableList<String>,
    enabled: Boolean = true,
    order: Int = 100,
    showAsAction: Int = MenuItem.SHOW_AS_ACTION_NEVER
  ): ForumSelectionSystemAction = ForumSelectionSystemAction(
    key = key,
    title = title,
    contentDescription = title,
    icon = null,
    enabled = enabled,
    order = order,
    showAsAction = showAsAction,
    invoke = {
      invocations += "$key:$selectedText"
      true
    }
  )

  private data class TextGeometry(
    val left: Int,
    val top: Int,
    val width: Int,
    val height: Int,
    val baseline: Int,
    val spanStartX: Float,
    val spanEndX: Float
  )

  private companion object {
    const val DRAW_PLAIN_TEXT = "highlight ownership follows text"
    const val DRAW_CODE_TEXT = "prefix prefix prefix prefix prefix mark follows text in horizontal code"

    fun mediaToken(copyText: String): String = JSONObject()
      .put("version", 1)
      .put(
        "prefix",
        JSONArray()
          .put(JSONObject().put("kind", "media").put("text", copyText))
      )
      .put("owners", JSONArray())
      .toString()

    fun inlineToken(): String = JSONObject()
      .put("version", 1)
      .put("prefix", JSONArray())
      .put(
        "owners",
        JSONArray().put(
          JSONObject()
            .put("text", "AB")
            .put("tape", JSONArray().put(JSONObject().put("at", 1).put("text", "[inline]")))
            .put("trailing", JSONArray())
        )
      )
      .toString()
  }
}
