/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

@file:Suppress("DEPRECATION")

package com.facebook.react.views.text

import android.util.DisplayMetrics
import com.facebook.react.uimanager.DisplayMetricsHolder
import org.assertj.core.api.Assertions.assertThat
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class TextLayoutManagerInlineViewSizeTest {

  @After
  fun tearDown() {
    DisplayMetricsHolder.setScreenDisplayMetrics(null)
  }

  @Test
  fun `inline view attachment width does not shrink with small font scale`() {
    val displayMetrics =
        DisplayMetrics().apply {
          density = 1f
          scaledDensity = 0.85f
        }
    DisplayMetricsHolder.setScreenDisplayMetrics(displayMetrics)

    assertThat(TextLayoutManager.inlineViewSizeToPixels(155.0)).isEqualTo(155)
  }

  @Test
  fun `inline view attachment width is rounded up to the pixel grid`() {
    val displayMetrics =
        DisplayMetrics().apply {
          density = 1f
          scaledDensity = 1f
        }
    DisplayMetricsHolder.setScreenDisplayMetrics(displayMetrics)

    assertThat(TextLayoutManager.inlineViewSizeToPixels(132.1)).isEqualTo(133)
  }

  @Test
  fun `pixel aligned attachments retain their width at fractional display densities`() {
    for (pixelDensity in listOf(2.625f, 3.5f)) {
      val displayMetrics =
          DisplayMetrics().apply {
            density = pixelDensity
            scaledDensity = pixelDensity * 0.9f
          }
      DisplayMetricsHolder.setScreenDisplayMetrics(displayMetrics)
      for (pixelWidth in 1..2000) {
        val measuredDip = (pixelWidth / pixelDensity).toDouble()
        assertThat(TextLayoutManager.inlineViewSizeToPixels(measuredDip))
            .describedAs("%s px at density %s", pixelWidth, pixelDensity)
            .isEqualTo(pixelWidth)
      }
      assertThat(TextLayoutManager.inlineViewSizeToPixels((132.25f / pixelDensity).toDouble()))
          .isEqualTo(133)
    }
  }
}
