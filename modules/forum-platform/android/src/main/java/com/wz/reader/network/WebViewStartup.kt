package com.wz.reader

import android.content.Context
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewOutcomeReceiver
import androidx.webkit.WebViewStartUpConfig
import androidx.webkit.WebViewStartUpResult
import androidx.webkit.WebViewStartupException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.ForkJoinPool
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import okio.AsyncTimeout

// MainActivity, the foreground observer and the proxy worker share one attempt.
// A proxy waiter may leave after 10 s and still observe a later successful startup.
internal class WebViewStartup(private val timeoutMs: Long = 30_000L) {
  private var started: CompletableFuture<Unit>? = null

  @Synchronized fun current(): CompletableFuture<Unit>? = started

  fun start(begin: (CompletableFuture<Unit>) -> Unit): CompletableFuture<Unit> {
    val ready = synchronized(this) {
      started?.takeUnless { it.isCompletedExceptionally }?.let { return it }
      CompletableFuture<Unit>().also { started = it }
    }
    val startedNanos = System.nanoTime()
    // Arm once, before dispatch. The main looper or the provider executor may itself be stuck.
    val deadline = object : AsyncTimeout() {
      override fun timedOut() {
        ready.completeExceptionally(TimeoutException("WebView 启动未完成"))
      }
    }
    deadline.timeout(timeoutMs, TimeUnit.MILLISECONDS)
    deadline.enter()
    // The proxy waiter can time out or its bridge can disappear before the provider settles.
    ready.whenComplete { _, error ->
      deadline.exit()
      DiagnosticJournal.recordWebViewStartup(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNanos), error)
    }
    ready.runProviderTask { begin(ready) }
    return ready
  }
}

private inline fun CompletableFuture<Unit>.runProviderTask(task: () -> Unit) {
  if (isCompletedExceptionally) return
  try {
    task()
  } catch (failure: Throwable) {
    if (failure !is Exception && failure !is LinkageError && failure !is AssertionError) throw failure
    completeExceptionally(failure)
  }
}

internal val webViewStartup = WebViewStartup()

fun startForumWebView(context: Context): CompletableFuture<Unit> = webViewStartup.start { ready ->
  // AndroidX also loads the provider on this executor, before it can register its outcome receiver.
  val background = Executor { task ->
    ForkJoinPool.commonPool().execute { ready.runProviderTask { task.run() } }
  }
  WebViewCompat.startUpWebView(
    context.applicationContext,
    WebViewStartUpConfig.Builder(background).build(),
    object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
      override fun onResult(result: WebViewStartUpResult) { ready.complete(Unit) }
      override fun onError(error: WebViewStartupException) { ready.completeExceptionally(error) }
    }
  )
}
