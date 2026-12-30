package com.wz.reader

import android.view.View
import android.view.WindowInsetsAnimation
import android.view.WindowInsets
import android.widget.FrameLayout
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.reactnativecommunity.webview.RNCWebViewWrapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class ComposerWebViewInsetsTest {
    @Test
    fun nativeViewportOwnsImeButOtherWebViewsKeepTheirInsets() {
        val context = RuntimeEnvironment.getApplication()
        val wrapper = FrameLayout(context)
        val child = View(context)
        wrapper.addView(child)
        var received: WindowInsetsCompat? = null
        fun assertDelivered(expectedIme: Int) {
            val insets = checkNotNull(received) { "Insets did not reach the WebView" }
            assertEquals(expectedIme, insets.getInsets(WindowInsetsCompat.Type.ime()).bottom)
            assertEquals(24, insets.getInsets(WindowInsetsCompat.Type.statusBars()).top)
            assertFalse(insets.isConsumed)
            received = null
        }
        ViewCompat.setOnApplyWindowInsetsListener(child) { _, insets -> received = insets; insets }
        val original = WindowInsetsCompat.Builder()
            .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, 336))
            .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.of(0, 24, 0, 16))
            .build()
        child.setWindowInsetsAnimationCallback(object : WindowInsetsAnimation.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
            override fun onProgress(insets: WindowInsets, runningAnimations: MutableList<WindowInsetsAnimation>): WindowInsets {
                received = WindowInsetsCompat.toWindowInsetsCompat(insets)
                return insets
            }
        })
        RNCWebViewWrapper.setAutomaticallyAdjustContentInsets(wrapper, false)
        for (height in listOf(336, 240, 80, 0, 40, 336)) {
            val frame = WindowInsetsCompat.Builder(original)
                .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, height)).build()
            wrapper.dispatchApplyWindowInsets(frame.toWindowInsets()!!)
            assertDelivered(0)
            wrapper.dispatchWindowInsetsAnimationProgress(frame.toWindowInsets()!!, mutableListOf())
            assertDelivered(0)
        }
        RNCWebViewWrapper.setAutomaticallyAdjustContentInsets(wrapper, true)
        wrapper.dispatchApplyWindowInsets(original.toWindowInsets()!!)
        assertDelivered(336)
        wrapper.dispatchWindowInsetsAnimationProgress(original.toWindowInsets()!!, mutableListOf())
        assertDelivered(336)
    }
}
