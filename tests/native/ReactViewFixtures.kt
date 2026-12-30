package com.wz.reader

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceRequest
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaScriptModule
import java.lang.reflect.Proxy

internal open class NoOpJsReactContext(context: Context) : BridgeReactContext(context) {
  override fun <T : JavaScriptModule> getJSModule(type: Class<T>): T =
    requireNotNull(type.cast(Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, _, _ -> null }))
}

internal class Request(
  private val rawUrl: String,
  private val mainFrame: Boolean,
  private val method: String = "GET",
  private val redirect: Boolean = false,
) : WebResourceRequest {
  override fun getUrl(): Uri = Uri.parse(rawUrl)
  override fun isForMainFrame(): Boolean = mainFrame
  override fun isRedirect(): Boolean = redirect
  override fun hasGesture(): Boolean = false
  override fun getMethod(): String = method
  override fun getRequestHeaders(): Map<String, String> = emptyMap()
}
