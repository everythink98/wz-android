package com.wz.reader

import java.io.IOException
import java.net.SocketTimeoutException
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import okio.ForwardingSource
import okio.buffer
import org.junit.Assert.*
import org.junit.Test

class GatewayBodyDiagnosticsTest {
  private val request = Request.Builder().url("https://www.v2ex.com/").build()

  private fun <T> withClients(
    sender: GatewaySender? = null,
    test: (OkHttpClient, OkHttpClient) -> T
  ): T {
    NetworkProxyRuntime.setLocalProxyPort(null, null)
    val base = OkHttpClient()
    val generation = ReadNetworkRuntimeGeneration(
      920, base, CookieJar.NO_COOKIES, NetworkProxySelector(), sender?.let { send -> { _: Long -> send } }
    )
    return try {
      test(generation.configureManagedClient(base.newBuilder()).build(), generation.mediaClient)
    } finally {
      NetworkProxyRuntime.blockNetworkRequests()
      generation.finishRetirement()
    }
  }

  private fun reply(r: Request) = Response.Builder().request(r).code(200)
    .message("OK").protocol(Protocol.HTTP_2).body("received".toResponseBody())

  private fun failingBody(error: IOException) = GatewaySender { r, _, _ ->
    val partial = object : ForwardingSource(Buffer().writeUtf8("part")) {
      override fun read(sink: Buffer, byteCount: Long): Long =
        super.read(sink, byteCount).also { if (it == -1L) throw error }
    }
    reply(r).body(partial.buffer().asResponseBody()).build()
  }

  private fun Call.events() = ReadNetworkDiagnostics.snapshot().map { it.fields }
    .filter { it["callId"] == opaqueNetworkIdentity(this) }

  private fun Call.terminals() = events().filter {
    it["phase"] == "call-failed" || it["phase"] == "call-end" || it["phase"] == "call-canceled"
  }

  @Test fun lateBodyTimeoutReplacesPrematureSuccessForForumAndMedia() {
    val error = SocketTimeoutException("private detail")
    withClients(failingBody(error)) { forum, media ->
      for ((lane, client) in listOf("forum" to forum, "media" to media)) {
        val call = client.newCall(request)
        call.execute().use {
          assertSame(error, assertThrows(IOException::class.java) { it.body!!.string() })
        }
        assertEquals(200, call.events().single { it["phase"] == "response-headers" }["status"])
        val terminal = call.terminals().single()
        assertEquals("call-failed", terminal["phase"])
        assertEquals("failure", terminal["outcome"])
        assertEquals("timeout", terminal["socketFailure"])
        assertEquals(lane, terminal["lane"])
        assertFalse(call.events().toString().contains("private detail"))
      }
    }
  }

  @Test fun onlyEofCompletesTaggedForumAndImageDownloadsAndReportsBytesOnce() {
    withClients(GatewaySender { r, _, _ -> reply(r).build() }) { forum, media ->
      val tag = RequestDiagnosticTag("session-test-body", "trace-16", "request-5")
      val article = request.newBuilder().tag(RequestDiagnosticTag::class.java, tag).build()
      for (call in listOf(forum.newCall(article), media.newCall(imageDiagnosticRequest(request, true)))) {
        call.execute().use {
          assertTrue("response headers are not a completed download", call.terminals().isEmpty())
          assertEquals("received", it.body!!.string())
        }
        call.cancel() // Consumer cleanup after EOF cannot change an already completed result.
        assertEquals(8L, call.events().single { it["phase"] == "response-body-end" }["byteCount"])
        assertEquals("success", call.terminals().single()["outcome"])
      }
    }
  }

  @Test fun readFailureAfterCancellationStaysOneCancellation() {
    withClients(failingBody(IOException("aborted"))) { _, media ->
      val call = media.newCall(imageDiagnosticRequest(request, true))
      call.execute().use {
        call.cancel()
        assertThrows(IOException::class.java) { it.body!!.string() }
      }
      assertEquals("canceled", call.terminals().single()["outcome"])
      assertFalse(call.events().any { it["phase"] == "response-body-end" })
    }
  }

  private fun nativeError(code: String, mayHaveSent: Boolean): com.yuetan.net.Transport.Failure {
    val constructor = com.yuetan.net.Transport.Failure::class.java.getDeclaredConstructor(
      String::class.java, Boolean::class.javaPrimitiveType, Throwable::class.java
    ).apply { isAccessible = true }
    return constructor.newInstance(code, mayHaveSent, null)
  }

  @Test fun preHeaderDiagnosticsKeepTheSendEstimateWithoutInferringConnectionReuse() {
    val tag = RequestDiagnosticTag("session-test-timeout", "trace-11", "request-2")
    for ((code, sent) in listOf("TLS_HANDSHAKE" to false, "TIMEOUT" to true, "CANCELED" to true)) {
      val call = OkHttpClient().newCall(request)
      val timing = GatewayTiming()
      timing.executing(3_500)
      val reason = if (code == "CANCELED") GatewayCancelReason.CALLER else null
      timing.record(tag, call, reason, nativeError(code, sent))
      val event = call.events().single()
      assertEquals("gateway-exchange", event["phase"])
      assertEquals(if (reason == null) "failure" else "canceled", event["outcome"])
      assertEquals(3_500, event["gatewayBudgetMs"])
      assertEquals(sent, event["mayHaveSent"])
      assertEquals(code.takeUnless { reason != null }, event["transportError"])
      assertFalse(event.containsKey("connectionReused"))
    }
  }

  @Test fun redialTimingKeepsUnsignedCountersAndOmitsUnavailableSamplesOnFailure() {
    val constructor = com.yuetan.net.Transport.Timing::class.java
      .getDeclaredConstructor(LongArray::class.java).apply { isAccessible = true }
    val tag = RequestDiagnosticTag("session-test-redial", "trace-15", "request-2")
    for (sent in listOf(false, true)) {
      val call = OkHttpClient().newCall(request)
      val timing = GatewayTiming()
      timing.executing(8000)
      val absent = -1L
      val values = if (sent)
        longArrayOf(6, 1, 4, absent, 3500, 2, 19, 3, 11, 1, 0, 0xffffffffL, 9, 0, 2)
      else longArrayOf(4, 1, 4, absent, 7995, absent, absent, 3, absent, absent, absent,
        absent, absent, absent, absent)
      timing.transport = constructor.newInstance(values)
      timing.record(tag, call, if (sent) GatewayCancelReason.CALLER else null,
        nativeError(if (sent) "CANCELED" else "TIMEOUT", sent))
      val event = call.events().single()
      assertEquals(if (sent) "headers" else "tls", event["transportPhase"])
      assertEquals(3L, event["dialRounds"])
      assertFalse(event.containsKey("proxyHandshakeMs"))
      if (sent) {
        assertEquals(0xffffffffL, event["tcpRttStartUs"])
        assertEquals(9L, event["tcpRttEndUs"])
        assertEquals(0L, event["tcpRetransmits"])
        assertEquals(2L, event["tcpUnacked"])
      } else {
        assertFalse(event.keys.any { it.startsWith("tcpRtt") || it == "tcpRetransmits" || it == "tcpUnacked" })
      }
    }
  }

  @Test fun retiringInnerExchangeBeforeHeadersDoesNotTurnCancellationIntoConnectionFailure() {
    for ((code, sent) in listOf("CONNECT_FAILED" to false, "TLS_HANDSHAKE" to false, "CANCELED" to false, "CANCELED" to true)) {
      val error = nativeError(code, sent)
      withClients(GatewaySender { _, _, _ -> throw error }) { forum, media ->
        for (client in listOf(forum, media)) {
          val call = client.newCall(request)
          assertSame(error, assertThrows(IOException::class.java) { call.execute() })
          assertFalse(call.isCanceled())
          call.cancel() // Late cleanup cannot replace a real failure or count cancellation twice.
          val terminal = call.terminals().single()
          if (code == "CANCELED") {
            assertEquals("canceled", terminal["outcome"])
          } else {
            assertEquals("failure", terminal["outcome"])
            assertEquals(code, terminal["transportError"])
            assertEquals(false, terminal["mayHaveSent"])
          }
        }
      }
    }
  }

  private enum class OuterCancel { NEVER, DURING_DNS, AFTER_FAILURE }

  @Test fun retiringDuringSystemDnsReportsOneCancellationRegardlessOfOuterCancellationOrder() {
    val selector = java.net.ProxySelector.getDefault()
    try {
      java.net.ProxySelector.setDefault(null)
      for (cancel in OuterCancel.entries) {
        val sender = GatewaySender { wire, plan, caller ->
          lateinit var operation: GatewayOperation
          val dns = object : okhttp3.Dns {
            override fun lookup(hostname: String): List<java.net.InetAddress> {
              if (cancel == OuterCancel.DURING_DNS) caller.cancel()
              operation.cancel()
              throw java.net.UnknownHostException("discarded")
            }
          }
          YuetanEngine(plan.owner, { error("no TLS") }, { _, _ -> error("no handshake") }, dns).use { engine ->
            operation = engine.prepare(wire, caller)
            operation.execute()
          }
        }
        withClients(sender) { forum, media ->
          val tag = RequestDiagnosticTag("session-test-retire", "trace-15", "request-4")
          val article = request.newBuilder().tag(RequestDiagnosticTag::class.java, tag).build()
          for (call in listOf(forum.newCall(article), media.newCall(imageDiagnosticRequest(request, true)))) {
            assertThrows(java.io.InterruptedIOException::class.java) { call.execute().close() }
            if (cancel == OuterCancel.AFTER_FAILURE) call.cancel()
            assertEquals(cancel != OuterCancel.NEVER, call.isCanceled())
            val exchange = call.events().single { it["phase"] == "gateway-exchange" }
            if (call.request() === article) assertEquals("request-4", exchange["requestId"])
            else assertEquals("glide", exchange["imageConsumer"])
            assertEquals("canceled", exchange["outcome"])
            assertEquals(if (cancel == OuterCancel.DURING_DNS) "caller" else "retired", exchange["cancelReason"])
            assertEquals(cancel.name, listOf("canceled"), call.terminals().map { it["outcome"] })
          }
        }
      }
    } finally {
      java.net.ProxySelector.setDefault(selector)
    }
  }

  private fun nativeBodyTerminal(code: String): Map<String, Any> {
    val error = nativeError(code, true)
    return withClients(failingBody(error)) { _, media ->
      val call = media.newCall(imageDiagnosticRequest(request, true))
      call.execute().use {
        assertSame(error, assertThrows(IOException::class.java) { it.body!!.string() })
      }
      assertFalse(call.isCanceled())
      call.terminals().single()
    }
  }

  @Test fun nativeBodyCancellationOnRouteRetirementIsNotAFailure() {
    assertEquals("canceled", nativeBodyTerminal("CANCELED")["outcome"])
  }

  @Test fun nativeBodyTimeoutIsRecognizedWithoutASocketExceptionWrapper() {
    val terminal = nativeBodyTerminal("TIMEOUT")
    assertEquals("failure", terminal["outcome"])
    assertEquals("TIMEOUT", terminal["transportError"])
    assertEquals(true, terminal["mayHaveSent"])
    assertEquals("timeout", terminal["socketFailure"])
    assertEquals("timeout", terminal["imageFailure"])
  }

  @Test fun bodylessReplyAndFailureBeforeHeadersDoNotWaitForAReader() {
    withClients(GatewaySender { r, _, _ ->
      if (r.method != "HEAD") throw SocketTimeoutException()
      reply(r).body("".toResponseBody()).build()
    }) { forum, _ ->
      val head = forum.newCall(request.newBuilder().head().build())
      head.execute().close()
      head.cancel()
      assertEquals("success", head.terminals().single()["outcome"])
      val failed = forum.newCall(request)
      assertThrows(SocketTimeoutException::class.java) { failed.execute() }
      assertEquals("failure", failed.terminals().single()["outcome"])
      assertFalse(failed.events().any { it["phase"] == "response-headers" })
    }
  }

  @Test fun earlyCloseOrCancellationNeverReportsAGatewaySuccess() {
    withClients(GatewaySender { r, _, _ -> reply(r).build() }) { forum, _ ->
      for (cancel in listOf(false, true)) {
        val call = forum.newCall(request)
        call.execute().use {
          assertEquals("r", it.body!!.source().readUtf8(1))
          if (cancel) call.cancel()
        }
        assertEquals(cancel, call.isCanceled())
        assertEquals("canceled", call.terminals().single()["outcome"])
      }
    }
  }

  @Test fun platformBodyKeepsItsOwnOkHttpCompletion() {
    MockWebServer().use { server ->
      server.enqueue(MockResponse().setBody("platform"))
      withClients { forum, _ ->
        val call = forum.newCall(imageDiagnosticRequest(Request.Builder().url(server.url("/")).build(), true))
        call.execute().use { assertEquals("platform", it.body!!.string()) }
        call.cancel()
        assertEquals(8L, call.events().single { it["phase"] == "response-body-end" }["byteCount"])
        assertEquals("success", call.terminals().single()["outcome"])
      }
    }
  }
}
