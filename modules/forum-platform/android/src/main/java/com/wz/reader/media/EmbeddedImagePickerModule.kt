package com.wz.reader

import android.app.Activity
import android.app.Dialog
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.ext.SdkExtensions
import android.view.Gravity
import android.view.SurfaceView
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.widget.Button
import android.widget.LinearLayout
import android.widget.Space
import android.widget.photopicker.EmbeddedPhotoPickerClient
import android.widget.photopicker.EmbeddedPhotoPickerFeatureInfo
import android.widget.photopicker.EmbeddedPhotoPickerProviderFactory
import android.widget.photopicker.EmbeddedPhotoPickerSession
import androidx.annotation.RequiresApi
import androidx.core.view.doOnLayout
import expo.modules.documentpicker.ImagePickerPresenter
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class EmbeddedImagePickerModule : Module(), ImagePickerPresenter {
    override fun definition() = ModuleDefinition { Name("EmbeddedImagePicker") }

    override fun createDialog(activity: Activity, onResult: (Uri?) -> Unit, onBrowse: () -> Unit): Dialog? {
        if (Build.VERSION.SDK_INT < 34 ||
            (Build.VERSION.SDK_INT < 36 && SdkExtensions.getExtensionVersion(34) < 15)
        ) return null
        return PhotoDialog(activity, onResult, onBrowse)
    }
}

/** A system-owned photo surface in the editor's window. No library access or second Activity. */
@RequiresApi(34)
private class PhotoDialog(
    private val activity: Activity,
    private val onResult: (Uri?) -> Unit,
    private val onBrowse: () -> Unit,
) : Dialog(activity, android.R.style.Theme_DeviceDefault_NoActionBar), EmbeddedPhotoPickerClient {
    private var session: EmbeddedPhotoPickerSession? = null
    private var selected: Uri? = null
    private val photos = object : SurfaceView(context) {
        override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
            super.onSizeChanged(w, h, oldw, oldh)
            if (w > 0 && h > 0) updateSession { it.notifyResized(w, h) }
        }

        override fun onConfigurationChanged(newConfig: Configuration) {
            super.onConfigurationChanged(newConfig)
            updateSession { it.notifyConfigurationChanged(newConfig) }
        }

        override fun onWindowVisibilityChanged(visibility: Int) {
            super.onWindowVisibilityChanged(visibility)
            updateSession { it.notifyVisibilityChanged(visibility == VISIBLE) }
        }
    }

    init {
        setOnCancelListener { onResult(null) }
        val bar = LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(Button(context, null, android.R.attr.borderlessButtonStyle).apply {
                text = "取消"
                setOnClickListener { cancel() }
            })
            addView(Space(context), LinearLayout.LayoutParams(0, 0, 1f))
            addView(Button(context, null, android.R.attr.borderlessButtonStyle).apply {
                text = "其他选图方式"
                setOnClickListener { onBrowse() }
            })
        }
        photos.setZOrderOnTop(true)
        window?.setDecorFitsSystemWindows(false)
        setContentView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setOnApplyWindowInsetsListener { view, insets ->
                val padding = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
                insets
            }
            addView(bar, MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            addView(photos, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        })
        photos.doOnLayout { view -> view.post { if (isShowing) openSession() } }
    }

    @Suppress("DEPRECATION", "NewApi")
    private fun openSession() {
        try {
            val features = EmbeddedPhotoPickerFeatureInfo.Builder()
                .setMimeTypes(listOf("image/*"))
                .setMaxSelectionLimit(1)
                .setPickerLaunchedInExpandedState(true)
                .build()
            EmbeddedPhotoPickerProviderFactory.create(activity).openSession(
                checkNotNull(photos.hostToken), photos.display.displayId, photos.width, photos.height,
                features, activity.mainExecutor, this
            )
        } catch (error: RuntimeException) {
            onSessionError(error)
        }
    }

    override fun onSessionOpened(newSession: EmbeddedPhotoPickerSession) {
        if (!isShowing) {
            runCatching { newSession.close() }
            return
        }
        session = newSession
        updateSession { photos.setChildSurfacePackage(it.surfacePackage) }
    }

    private inline fun updateSession(change: (EmbeddedPhotoPickerSession) -> Unit) {
        val current = session ?: return
        try {
            change(current)
        } catch (error: RuntimeException) {
            onSessionError(error)
        }
    }

    override fun onSessionError(error: Throwable) {
        if (!isShowing) return
        // Only fall back while opening. A lost provider must not start a second picker
        // after the user has interacted with the first one or left the app.
        if (session == null && photos.isShown && !activity.isFinishing && !activity.isDestroyed) {
            onBrowse()
        } else {
            onResult(null)
        }
    }

    override fun onUriPermissionGranted(uris: List<Uri>) {
        selected = uris.singleOrNull()
    }

    override fun onUriPermissionRevoked(uris: List<Uri>) {
        if (uris.contains(selected)) selected = null
    }

    override fun onSelectionComplete() {
        if (isShowing) onResult(selected)
    }

    override fun onDetachedFromWindow() {
        val previous = session
        session = null
        runCatching { previous?.close() }
        super.onDetachedFromWindow()
    }
}
