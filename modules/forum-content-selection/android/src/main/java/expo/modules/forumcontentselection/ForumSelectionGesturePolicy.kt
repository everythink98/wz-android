package expo.modules.forumcontentselection

import kotlin.math.min

internal fun forumLongPressMotionTolerancePx(
  scaledTouchSlopPx: Float,
  density: Float
): Float = min(scaledTouchSlopPx, 4f * density)

internal fun forumCoordinateInRoot(local: Float, hostScreen: Int, rootScreen: Int) = local + (hostScreen - rootScreen)

internal inline fun <K, V> MutableMap<K, V>.retainForumSelectionRow(key: K, active: Boolean, value: () -> V) {
  if (active) this[key] = value()
}
