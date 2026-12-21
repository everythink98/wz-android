/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

package com.facebook.react.modules.fresco

import android.net.Uri
import com.facebook.imagepipeline.producers.NetworkFetcher
import com.facebook.imagepipeline.producers.ProducerContext
import com.facebook.imagepipeline.producers.ProducerContextCallbacks
import com.facebook.imagepipeline.request.ImageRequestBuilder
import com.facebook.react.bridge.JavaOnlyMap
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.kotlin.any
import org.mockito.kotlin.doAnswer
import org.mockito.kotlin.mock
import org.mockito.kotlin.whenever
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class ReactOkHttpNetworkFetcherTest {
  @After
  fun resetInjection() {
    FrescoModule::class.java.getDeclaredField("networkFetcherFactory").apply {
      isAccessible = true
      set(null, null)
    }
  }

  @Test
  fun retainedFetcherUsesInjectedFactoryAndIndependentCancellationExecutor() {
    val observed = AtomicReference<Request>()
    fun client() = OkHttpClient.Builder().addInterceptor { chain ->
      observed.set(chain.request())
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
          .code(200).message("OK").body("image".toResponseBody()).build()
    }.build()
    val old = client()
    val current = AtomicReference(old)
    val cancellations = AtomicInteger()
    FrescoModule.setNetworkFetcherFactory(
        Call.Factory { current.get().newCall(it) },
        Executor { cancellations.incrementAndGet(); it.run() })
    val fetcher = FrescoModule.createNetworkFetcher(old)
    current.set(client())
    old.dispatcher.executorService.shutdown()
    try {
      val context = mock<ProducerContext>()
      val cancellation = AtomicReference<ProducerContextCallbacks>()
      whenever(context.imageRequest).thenReturn(ReactNetworkImageRequest.fromBuilderWithHeaders(
          ImageRequestBuilder.newBuilderWithSource(Uri.parse("https://example.test/image")),
          JavaOnlyMap.of("X-Test", "retained"), ImageCacheControl.RELOAD))
      doAnswer { cancellation.set(it.getArgument(0)); null }.whenever(context).addCallbacks(any())
      val completed = CountDownLatch(1)
      val result = AtomicReference<String>()
      fetcher.fetch(fetcher.createFetchState(mock(), context), object : NetworkFetcher.Callback {
        override fun onResponse(stream: InputStream, length: Int) {
          result.set(stream.bufferedReader().readText()); completed.countDown()
        }
        override fun onFailure(error: Throwable) { completed.countDown() }
        override fun onCancellation() { completed.countDown() }
      })
      assertTrue(completed.await(5, TimeUnit.SECONDS))
      assertEquals("image", result.get())
      assertEquals("retained", observed.get().header("X-Test"))
      assertTrue(observed.get().cacheControl.noCache)
      cancellation.get().onCancellationRequested()
      assertEquals(1, cancellations.get())
    } finally { current.get().dispatcher.executorService.shutdown(); current.get().connectionPool.evictAll() }
  }

  @Test
  fun defaultFetcherStillUsesTheSuppliedClient() {
    val calls = AtomicInteger()
    val client = OkHttpClient.Builder().eventListenerFactory { calls.incrementAndGet(); okhttp3.EventListener.NONE }.build()
    val fetcher = FrescoModule.createNetworkFetcher(client)
    val factory = com.facebook.imagepipeline.backends.okhttp3.OkHttpNetworkFetcher::class.java
        .getDeclaredField("callFactory").apply { isAccessible = true }.get(fetcher) as Call.Factory
    factory.newCall(Request.Builder().url("https://example.test/image").build())
    assertEquals(1, calls.get())
    assertSame(client, factory)
  }
}
