package com.wz.reader

import android.net.Uri
import android.webkit.WebResourceRequest
import java.nio.ByteBuffer
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Connection
import okhttp3.EventListener
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.json.JSONArray
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class WebViewGatewayTest : DohTestFixture() {
  private val cdk = "https://cdk.linux.do"
  private val forum = "https://linux.do"
  private val id = "00000000-0000-4000-8000-000000000001"
  private val other = "00000000-0000-4000-8000-000000000002"
  private val bytes = byteArrayOf(0, 1, -1, 2)

  private fun packet(key: String, url: String, body: ByteArray = bytes, method: String = "POST",
    kind: String = "fetch", offset: Int = 0, last: Boolean = true): ByteArray {
    val header = JSONArray(listOf(key, method, url, kind, offset, last)).toString().toByteArray()
    return ByteBuffer.allocate(4 + header.size + body.size).putInt(header.size).put(header).put(body).array()
  }

  private fun resource(
    url: String, verb: String = "GET", headers: Map<String, String> = emptyMap(), main: Boolean = false
  ) = object : WebResourceRequest {
    override fun getUrl() = Uri.parse(url)
    override fun getMethod() = verb
    override fun getRequestHeaders() = headers
    override fun isForMainFrame() = main
    override fun hasGesture() = false
    override fun isRedirect() = false
  }

  private fun upload(key: String, url: String, verb: String = "POST") =
    resource(url, verb, mapOf("x-wz-body" to key))

  @Test fun ordinaryPageReadsNeverStartANativeCallEvenWithoutAnActiveCertificate() {
    withServer { web, gateway, transport ->
      web.enqueue(MockResponse().setBody("unwanted"))
      val page = resource("$forum/page", main = true)
      assertNull(transport.intercept(page))
      assertNull(gateway.request(resource("$forum/site.js")))
      assertNull(gateway.request(page))
      assertEquals(0, web.requestCount)
    }
  }

  @Test fun loginAndReadWindowsDoNotGrantTheProviderTheForumsBodyBridge() {
    for (invalid in listOf("http://linux.do", "https://github.com", "https://challenges.cloudflare.com",
      "https://linux.do:444", "https://linux.do/path", "https://linux.do.invalid", "https://user@linux.do",
      "https://other.nodeseek.com", "https://cdk.linux.do")) {
      assertNull(WebViewGateway.forWindow("document", false, emptySet(), invalid))
    }
    assertNull(WebViewGateway.forWindow("read", false, emptySet(), null))
    assertNull(WebViewGateway.forWindow("document", true, emptySet(), forum))
    assertNull(WebViewGateway.forWindow("submit", true, setOf(forum), forum))
    assertNull(WebViewGateway.forWindow("document", false, setOf(cdk), forum))
    for (origin in listOf(forum, "https://www.nodeseek.com", "https://www.yaohuo.me")) {
      val login = requireNotNull(WebViewGateway.forWindow("document", false, emptySet(), origin))
      val read = requireNotNull(WebViewGateway.forWindow("read", false, emptySet(), origin))
      for (gateway in listOf(login, read)) {
        assertNull(gateway.request(resource(origin + "/", main = true)))
        assertEquals(origin + "/", gateway.request(resource(origin + "/"), worker = true)?.url.toString())
        assertNull(gateway.request(resource("https://github.com/login", main = true)))
        assertNull(gateway.request(resource("https://challenges.cloudflare.com/widget.js")))
        assertNull(gateway.stage("https://github.com", packet(id, "$origin/session")))
        assertNull(gateway.request(resource("https://github.com/session", "POST")))
      }
      assertNull(read.stage(origin, packet(id, "$origin/session")))
      assertThrows(IllegalArgumentException::class.java) { read.request(upload(id, "$origin/session")) }
      assertEquals(id, login.stage(origin, packet(id, "$origin/session")))
      assertEquals("POST", login.request(upload(id, "$origin/session"))?.method)
    }
  }

  @Test fun githubAuthorizationIsABrowserNavigationAndNeverASubmissionToTheProvider() {
    val gateway = requireNotNull(WebViewGateway.forWindow("document", false, emptySet(), forum))
    val url = "$forum/auth/github"
    val target = "https://github.com/login/oauth/authorize?client_id=fixture&state=opaque"
    fun redirect(status: Int, location: String, source: String = url, frame: Boolean = true): Response {
      val post = postForm(gateway, source)
      return gateway.verificationResponse(post, frame) {
        assertEquals("linux.do", it.url.host)
        Response.Builder().request(it).protocol(Protocol.HTTP_2).code(status).message("Redirect")
          .addHeader("Location", location).addHeader("Set-Cookie", "step=1; Secure")
          .body("".toResponseBody()).build()
      }
    }
    for (status in listOf(302, 303)) redirect(status, target).use {
      assertEquals(200, it.code)
      assertEquals("no-referrer", it.header("Referrer-Policy"))
      assertEquals("step=1; Secure", it.header("Set-Cookie"))
      val html = it.body!!.string()
      assertTrue(html.contains("https://github.com/login/oauth/authorize?client_id=fixture&amp;state=opaque"))
      assertFalse(html.contains("method="))
    }
    redirect(307, target).use { assertEquals(307, it.code) }
    redirect(302, target, "$forum/other").use { assertEquals(302, it.code) }
    redirect(302, target, frame = false).use { assertEquals(302, it.code) }
    for (bad in listOf("https://github.com.example/login/oauth/authorize", "https://github.com/other",
      "http://github.com/login/oauth/authorize", "https://user@github.com/login/oauth/authorize")) {
      redirect(302, bad).use { assertEquals(302, it.code) }
    }
    assertNull(gateway.request(resource(target, main = true)))
  }

  private fun postForm(gateway: WebViewGateway, url: String): Request {
    assertEquals(id, gateway.stage(forum, packet(id, url, kind = "form")))
    return requireNotNull(gateway.request(resource("$url?__wz_form=$id", "POST", main = true)))
  }

  @Test fun requestsAreBoundToOneWindowExactOriginUrlAndMethod() {
    val gateway = WebViewGateway(setOf(cdk, forum))
    val url = "$forum/path?value=1"
    val receive = upload(id, url)
    assertNull(gateway.stage("https://not.example", packet(id, url)))
    for (invalid in listOf("http://linux.do/", "$forum:444/", "https://user@linux.do/", "$forum.example/path")) {
      assertEquals("!$id", gateway.stage(forum, packet(id, invalid)))
    }
    assertNull(gateway.stage(forum, byteArrayOf(127, 0, 0, 0)))
    assertNull(gateway.request(resource(url, "POST")))
    assertNull(gateway.request(resource("https://other.example/")))
    for (otherRequest in listOf(
      upload(id, "$forum/path?value=2"), upload(id, url, "PUT"), upload(id, "$cdk/path"),
      resource(url, "POST", mapOf("Origin" to cdk, "X-WZ-Body" to id)),
      resource(url, "POST", mapOf("X-WZ-Body" to id), main = true)
    )) {
      assertEquals(id, gateway.stage(forum, packet(id, url)))
      assertThrows(IllegalArgumentException::class.java) { gateway.request(otherRequest) }
      assertThrows(IllegalArgumentException::class.java) { gateway.request(receive) }
    }
    assertEquals(id, gateway.stage(forum, packet(id, url)))
    assertThrows(IllegalArgumentException::class.java) { WebViewGateway(setOf(forum)).request(receive) }
    gateway.close()
    assertNull(gateway.stage(forum, packet(other, url)))
    assertThrows(IllegalArgumentException::class.java) { gateway.request(receive) }
  }

  @Test fun parallelRequestsToTheSameUrlHaveDistinctOneUseBodiesAndBoundedLifetimes() {
    var now = 0L
    val gateway = WebViewGateway(setOf(forum)) { now }
    val url = "$forum/check"
    assertEquals(id, gateway.stage(forum, packet(id, url)))
    assertEquals("!$id", gateway.stage(forum, packet(id, url, byteArrayOf(9))))
    assertEquals(other, gateway.stage(forum, packet(other, url, byteArrayOf(7))))
    for ((key, expected) in listOf(other to byteArrayOf(7), id to bytes)) {
      val buffer = Buffer()
      val request = requireNotNull(gateway.request(upload(key, url)))
      request.body!!.writeTo(buffer)
      assertArrayEquals(expected, buffer.readByteArray())
      assertThrows(IllegalArgumentException::class.java) { gateway.request(upload(key, url)) }
      assertEquals("!$key", gateway.stage(forum, packet(key, url)))
      gateway.finish(request)
    }
    assertEquals("!$id", gateway.stage(forum, packet(id, url, ByteArray(65537))))
    assertEquals(id, gateway.stage(forum, packet(id, url, ByteArray(65536))))
    now += 10_001
    assertThrows(IllegalArgumentException::class.java) { gateway.request(upload(id, url)) }
    assertEquals(other, gateway.stage(forum, packet(other, url)))
  }

  @Test fun onlyBrowserCorsSubmissionsMayCrossBetweenAllowedOrigins() {
    val gateway = WebViewGateway(setOf(forum, cdk))
    val url = "$cdk/upload"
    val headers = mapOf("X-WZ-Body" to id, "Origin" to forum, "Sec-Fetch-Mode" to "cors")
    for (invalid in listOf(headers - "Origin", headers + ("Origin" to cdk), headers + ("Sec-Fetch-Mode" to "no-cors"))) {
      assertEquals(id, gateway.stage(forum, packet(id, url)))
      assertThrows(IllegalArgumentException::class.java) { gateway.request(resource(url, "POST", invalid)) }
    }
    assertEquals(id, gateway.stage(forum, packet(id, url)))
    val request = requireNotNull(gateway.request(resource(url, "POST", headers)))
    assertEquals(forum, request.header("Origin"))
    assertNull(request.header("X-WZ-Body"))
    assertEquals("!$id", gateway.stage(forum, packet(id, url, kind = "form")))
  }

  @Test fun formMustBeAnExactSingleUseMainFramePostWithNoInternalQueryParameterSent() {
    val gateway = WebViewGateway(setOf(forum))
    val url = "$forum/save?a=%20&b="
    val tagged = "$url&__wz_form=$id"
    val headers = mapOf("Origin" to forum, "Content-Type" to "application/x-www-form-urlencoded")
    val nav = resource(tagged, "POST", headers, main = true)
    for (invalid in listOf(resource(tagged, "POST", headers), resource(tagged, "GET", headers, main = true),
        resource(tagged, "POST", headers + ("Origin" to cdk), main = true))) {
      assertEquals(id, gateway.stage(forum, packet(id, url, kind = "form")))
      assertThrows(IllegalArgumentException::class.java) { gateway.request(invalid) }
    }
    assertEquals(id, gateway.stage(forum, packet(id, url, kind = "form")))
    val request = requireNotNull(gateway.request(nav))
    assertEquals(url, request.url.toString())
    assertArrayEquals(bytes, Buffer().also { request.body!!.writeTo(it) }.readByteArray())
    assertThrows(IllegalArgumentException::class.java) { gateway.request(nav) }
    for (code in listOf(302, 303, 307, 308)) {
      var attempts = 0
      gateway.verificationResponse(request, true) {
        attempts++
        Response.Builder().request(it).protocol(Protocol.HTTP_2).code(code).message("redirect")
          .header("Location", "/received").body("".toResponseBody()).build()
      }.use { assertEquals(if (code == 308) code else 200, it.code) }
      assertEquals(1, attempts)
    }
  }

  @Test fun continuationsNeedExactOffsetsAndAcknowledgmentsFromTheWriter() {
    val gateway = WebViewGateway(setOf(forum, cdk))
    val url = "$forum/upload"
    val part = ByteArray(65536) { it.toByte() }
    val ack = mutableListOf<String>()
    assertEquals(id, gateway.stage(forum, packet(id, url, part, last = false)))
    val request = requireNotNull(gateway.request(upload(id, url)))
    assertThrows(IllegalArgumentException::class.java) { gateway.request(upload(id, url)) }
    assertEquals("!$id", gateway.stage(forum, packet(id, url, offset = 42), ack::add))
    val second = packet(id, url, offset = part.size)
    assertEquals("!$id", gateway.stage(cdk, second, ack::add))
    assertNull(gateway.stage(forum, second, ack::add))
    assertTrue(ack.isEmpty())
    val out = Buffer()
    request.body!!.writeTo(out)
    assertEquals(listOf(id), ack)
    assertArrayEquals(part + bytes, out.readByteArray())
    assertEquals("!$id", gateway.stage(forum, second, ack::add))
    gateway.finish(request)
    assertThrows(IllegalArgumentException::class.java) { gateway.request(upload(id, url)) }
  }

  @Test fun closingOrCancelingRejectsPendingTransfersAndReleasesTheWriter() {
    for (close in listOf(true, false)) {
      val gateway = WebViewGateway(setOf(forum))
      val url = "$forum/upload"
      assertEquals(id, gateway.stage(forum, packet(id, url, last = false)))
      val request = requireNotNull(gateway.request(upload(id, url)))
      var ack = ""
      assertNull(gateway.stage(forum, packet(id, url, offset = bytes.size)) { ack = it })
      if (close) gateway.close() else gateway.cancel(forum, id)
      assertEquals("!$id", ack)
      assertThrows(java.io.IOException::class.java) { request.body!!.writeTo(Buffer()) }
    }
  }

  @Test fun browserReceivesSafeSameOriginNavigationAndChoosesNewCookies() {
    for (origin in listOf(cdk, "https://two.example")) {
      val request = Request.Builder().url("$origin/").build()
      fun redirect(location: String) = WebViewGateway(setOf(origin)).verificationResponse(request, true) {
        Response.Builder().request(it).protocol(Protocol.HTTP_2).code(307).message("redirect")
          .header("Location", location).addHeader("Set-Cookie", "a=1").addHeader("Set-Cookie", "b=2")
          .body("ignored".toResponseBody()).build()
      }
      redirect("/login?a=1&b=2").use { result ->
        assertEquals(200, result.code)
        assertEquals(listOf("a=1", "b=2"), result.headers("Set-Cookie"))
        assertTrue(result.body!!.string().contains("$origin/login?a=1&amp;b=2"))
        assertEquals("no-store", result.header("Cache-Control"))
      }
      for (location in listOf("//other.example/x", "/", "javascript:alert(1)", "http://two.example/", "$origin:8443/")) {
        redirect(location).use { assertEquals(307, it.code) }
      }
    }
  }

  @Test fun publicScriptRedirectionDropsPathSpecificHeaders() {
    val initial = Request.Builder().url("$forum/script.js").header("Cookie", "a=1").header("X-Test", "sensitive").build()
    var calls = 0
    val result = WebViewGateway(setOf(forum)).verificationResponse(initial, false) { request ->
      calls++
      val response = Response.Builder().request(request).protocol(Protocol.HTTP_2).message("test")
      if (calls == 1) response.code(302).header("Location", "/v2.js").body("".toResponseBody()).build()
      else {
        assertEquals("$forum/v2.js", request.url.toString())
        assertFalse(request.headers.names().any { it in setOf("Cookie", "X-Test") })
        response.code(404).body("".toResponseBody()).build()
      }
    }
    result.use { assertEquals(404, it.code) }
    assertEquals(2, calls)
  }

  private fun withServer(
    submit: Boolean = false, window: WebViewGateway? = null,
    dns: DohResolver = resolver { q -> answerFor(q, ech = true) },
    onHandshake: (String) -> Unit = {},
    test: (MockWebServer, WebViewGateway, WebViewTransport) -> Unit
  ) {
    val runtime = NetworkProxyRuntime
    val route = runtime.encryptedTransport(dns)
    runtime.setLocalProxyPort(49152, route)
    try {
      MockWebServer().use { web ->
        val trust = web.startHttps("cdk.linux.do", "linux.do", "www.nodeseek.com")
        val client = verificationClient(route).newBuilder()
          .socketFactory(fixtureSockets(web, mutableListOf()))
          .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
          .eventListener(object : EventListener() {
            override fun secureConnectEnd(call: Call, handshake: okhttp3.Handshake?) {
              if (handshake != null) onHandshake(call.request().url.host)
            }

            override fun connectionAcquired(call: Call, connection: Connection) {
              DohCallScope.recordTlsSocket(connection.socket())
            }
          }).build()
        val gateway = window ?: if (submit) WebViewGateway(setOf(forum), WebViewPurpose.SUBMIT)
          else WebViewGateway(setOf(cdk, forum))
        WebViewTransport(route, client, gateway).use { test(web, gateway, it) }
      }
    } finally {
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun canceledFetchStopsPreflightBeforeAnyWrite() = cancelDuringLookup(DohMessage.HTTPS, "fetch")

  @Test fun canceledXhrStopsAddressLookupBeforeAnyWrite() = cancelDuringLookup(DohMessage.A, "xhr")

  @Test fun canceledStreamStopsPreflightBeforeAnyWrite() = cancelDuringLookup(DohMessage.HTTPS, "xhr", stream = true)

  private fun cancelDuringLookup(type: Int, kind: String, stream: Boolean = false) {
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val cancelled = CountDownLatch(1)
    val dns = resolver(cancelled = cancelled) { q ->
      if (q[q.size - 3].toInt() == type) {
        entered.countDown()
        release.reached()
      }
      answerFor(q, ech = true)
    }
    withServer(dns = dns) { web, gateway, transport ->
      web.enqueue(MockResponse().setBody("unexpected"))
      val url = "$forum/session"
      assertEquals(id, gateway.stage(forum, packet(id, url, kind = kind, last = !stream)))
      val response = background { requireNotNull(transport.intercept(upload(id, url))) }
      val stopped = try {
        entered.reached()
        gateway.cancel(forum, id)
        cancelled.await(1, TimeUnit.SECONDS)
      } finally {
        release.countDown()
      }
      val result = response.get(5, TimeUnit.SECONDS)
      result.data.close()
      assertEquals(0, web.requestCount)
      assertTrue(stopped)
      assertEquals(502, result.statusCode)
      assertEquals(id, gateway.stage(forum, packet(id, url)))
    }
  }

  @Test fun canceledXhrStopsWaitingForResponseWithoutResending() =
    withServer { web, gateway, transport ->
      web.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
      val url = "$forum/session"
      assertEquals(id, gateway.stage(forum, packet(id, url, kind = "xhr")))
      val response = background { requireNotNull(transport.intercept(upload(id, url))) }
      assertArrayEquals(bytes, requireNotNull(web.takeRequest(5, TimeUnit.SECONDS)).body.readByteArray())
      gateway.cancel(forum, id)
      val result = response.get(2, TimeUnit.SECONDS)
      result.data.close()
      assertEquals(502, result.statusCode)
      assertEquals(1, web.requestCount)
    }

  @Test fun aControllingWorkerCanFetchBeforeTheFirstClientCertificateChallenge() {
    val algorithm = javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm()
    val ns = "https://www.nodeseek.com"
    val window = requireNotNull(WebViewGateway.forWindow("document", false, emptySet(), ns))
    try {
      withServer(window = window) { web, _, transport ->
        val route = requireNotNull(NetworkProxyRuntime.currentEchTransport())
        WebViewCertificateTrust.open(GatewayCertificateTest.identity()) { NetworkProxyRuntime.currentEchTransport() === route }.use {
          assertTrue(it.isCurrent)
          val url = "$ns/login"
          // Ordinary navigation still belongs to the gateway. A controlling
          // worker has no WebContents for a first client certificate callback.
          assertNull(transport.intercept(resource(url, main = true)))
          assertNull(WebViewTransport.workerRead(resource("$forum/login")))
          assertNull(WebViewTransport.workerRead(resource(url, "POST")))
          assertEquals(0, web.requestCount)
          web.enqueue(MockResponse().setBody("login"))
          val response = requireNotNull(WebViewTransport.workerRead(resource(url)))
          assertEquals("login", response.data.bufferedReader().use { it.readText() })
          assertEquals(1, web.requestCount)
        }
      }
    } finally {
      if (algorithm != javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm()) {
        java.security.Security.setProperty("ssl.TrustManagerFactory.algorithm", algorithm)
        java.security.Security.removeProvider("WzWebViewGateway")
      }
    }
  }

  @Test fun aBrowserConnectionLetsWorkerReadsProceedWithoutHoldingNativeBodies() {
    val ns = "https://www.nodeseek.com"
    val window = requireNotNull(WebViewGateway.forWindow("document", false, emptySet(), ns))
    withServer(window = window) { web, _, _ ->
      val owner = NetworkProxyRuntime.routeConnections
      owner.browserConnected("nodeseek.com")
      web.enqueue(MockResponse().setBody("cold"))
      val read = resource("$ns/first.js")
      val first = requireNotNull(WebViewTransport.workerRead(read))
      assertEquals("cold", first.data.bufferedReader().use { it.readText() })

      owner.browserConnected("www.nodeseek.com")
      web.enqueue(MockResponse().setBody("unexpected native read"))
      repeat(12) { index ->
        assertNull(WebViewTransport.workerRead(resource("$ns/asset/$index")))
      }
      assertEquals(1, web.requestCount)
    }
    withServer(window = WebViewGateway(setOf(ns))) { web, _, _ ->
      web.enqueue(MockResponse().setBody("new route"))
      val first = requireNotNull(WebViewTransport.workerRead(resource("$ns/")))
      assertEquals("new route", first.data.bufferedReader().use { it.readText() })
    }
  }

  @Test fun workerReadsUseOnlyTheOpenForumWindowAndChromiumsSelectedCookies() {
    val ns = "https://www.nodeseek.com"
    val read = resource("$ns/", headers = mapOf("Cookie" to "selected=1"))
    assertNull(WebViewTransport.workerRead(read))
    for (window in listOf(
      requireNotNull(WebViewGateway.forWindow("read", false, emptySet(), ns)),
      requireNotNull(WebViewGateway.forWindow("document", false, emptySet(), ns)),
      requireNotNull(WebViewGateway.forWindow("document", false, setOf(ns, "https://nodeseek.com"), null))
    )) {
      withServer(window = window) { web, _, transport ->
        assertNull(WebViewTransport.workerRead(resource("$forum/")))
        assertNull(WebViewTransport.workerRead(resource("https://www.nodeseek.com.invalid/")))
        assertNull(WebViewTransport.workerRead(resource("$ns/", "POST")))
        assertNull(WebViewTransport.workerRead(upload(id, "$ns/", "GET")))
        assertNull(WebViewTransport.workerRead(resource("$ns/?__wz_form=$id")))
        assertNull(WebViewTransport.workerRead(resource("http://www.nodeseek.com/")))
        assertNull(WebViewTransport.workerRead(resource("https://www.nodeseek.com:444/")))
        assertEquals(0, web.requestCount)
        web.enqueue(MockResponse().setBody("ready"))
        val response = requireNotNull(WebViewTransport.workerRead(read))
        assertEquals("ready", response.data.bufferedReader().use { it.readText() })
        assertEquals("selected=1", web.takeRequest().getHeader("Cookie"))
        transport.close()
        assertNull(WebViewTransport.workerRead(read))
        assertEquals(1, web.requestCount)
      }
    }
  }

  @Test fun serviceWorkersFollowTheDeclaredOriginsAcrossForumsButCannotBorrowSubmissionWindows() {
    val request = resource("$forum/login")
    withServer(submit = true) { web, _, _ ->
      assertNull(WebViewTransport.workerRead(request))
      assertEquals(0, web.requestCount)
    }
    withServer { web, _, _ ->
      val route = requireNotNull(NetworkProxyRuntime.currentEchTransport())
      WebViewTransport(route, gateway = WebViewGateway(setOf(forum))).use {
        assertNull(WebViewTransport.workerRead(request))
      }
      assertNull(WebViewTransport.workerRead(resource("https://github.com/login")))
      assertEquals(0, web.requestCount)
      web.enqueue(MockResponse().setBody("forum"))
      val response = requireNotNull(WebViewTransport.workerRead(request))
      assertEquals("forum", response.data.bufferedReader().use { it.readText() })
      assertEquals(1, web.requestCount)
    }
  }

  @Test fun onlyHiddenNodeSeekReadsSkipNetworkImagesAndDetachRestoresTheSetting() {
    val view = android.webkit.WebView(org.robolectric.RuntimeEnvironment.getApplication())
    try {
      for (origin in listOf("https://www.nodeseek.com", forum)) {
        for (mode in listOf("read", "document")) {
          for (blocked in listOf(false, true)) {
            view.settings.blockNetworkImage = blocked
            val gateway = requireNotNull(WebViewGateway.forWindow(mode, false, emptySet(), origin))
            gateway.configureRead(view.settings)
            assertEquals(blocked || (origin != forum && mode == "read"), view.settings.blockNetworkImage)
            gateway.detach()
            assertEquals(blocked, view.settings.blockNetworkImage)
          }
        }
      }
    } finally {
      view.destroy()
    }
  }

  @Test fun sameOriginForm307NavigatesWithFreshCookiesAndOneSingleUseBody() =
    withServer { web, gateway, transport ->
      val url = "$cdk/submit"
      val target = "$cdk/login?next=1&step=2"
      val data = "x=one&x=two&action=go".toByteArray()
      assertEquals(id, gateway.stage(cdk, packet(id, url, data, kind = "form")))
      web.enqueue(MockResponse().setResponseCode(307).addHeader("Location", "/login?next=1&step=2"))
      val original = resource("$url?__wz_form=$id", "POST", mapOf("Origin" to cdk, "Cookie" to "old=1"), true)
      val result = requireNotNull(transport.intercept(original))
      assertEquals(200, result.statusCode)
      val page = result.data.bufferedReader().use { it.readText() }
      assertFalse(page.contains("action=go"))
      assertFalse(page.contains("old=1"))
      val action = requireNotNull(Regex("""action="([^"]+)"""").find(page)).groupValues[1].replace("&amp;", "&")
      assertEquals(target, action.substringBefore("&__wz_form="))
      assertFalse(action.endsWith(id))
      assertEquals(1, web.requestCount)
      val sent = web.takeRequest()
      assertEquals("/submit", sent.path)
      assertArrayEquals(data, sent.body.readByteArray())
      web.enqueue(MockResponse().setBody("done"))
      val next = resource(action, "POST", mapOf("Origin" to cdk, "Cookie" to "stage=next"), true)
      val accepted = requireNotNull(transport.intercept(next))
      assertEquals("done", accepted.data.bufferedReader().use { it.readText() })
      val moved = web.takeRequest()
      assertEquals("POST", moved.method)
      assertEquals("/login?next=1&step=2", moved.path)
      assertEquals("stage=next", moved.getHeader("Cookie"))
      assertNull(moved.getHeader(UPLOAD_SINGLE_SHOT_HEADER))
      assertArrayEquals(data, moved.body.readByteArray())
      assertEquals(502, transport.intercept(next)?.statusCode)
      assertEquals(502, transport.intercept(original)?.statusCode)
      assertEquals(2, web.requestCount)
    }

  @Test fun formRedirectCannotChangeOriginLoopReuseAContinuationOrOutliveTheWindow() {
    var time = 0L
    val gateway = WebViewGateway(setOf(forum, cdk)) { time }
    val url = "$cdk/post"
    fun post(action: String) = resource(action, "POST", mapOf("Origin" to cdk), true)
    fun start(): Request {
      assertEquals(id, gateway.stage(cdk, packet(id, url, kind = "form")))
      return requireNotNull(gateway.request(post("$url?__wz_form=$id")))
    }
    fun redirect(request: Request, vararg locations: String) = gateway.verificationResponse(request, true) {
      Response.Builder().request(it).protocol(Protocol.HTTP_2).code(307).message("redirect")
        .apply { locations.forEach { location -> addHeader("Location", location) } }
        .addHeader("Set-Cookie", "stage=next; Path=/login; Secure")
        .body("".toResponseBody()).build()
    }
    for (target in listOf("/post", "/post#self", "/login?__wz_form=bad", "$forum/login",
        "https://untrusted.test/", "https://user@cdk.linux.do/login", "http://cdk.linux.do/")) {
      redirect(start(), target).use { assertEquals(307, it.code) }
    }
    redirect(start(), "/ok", "/other").use { assertEquals(307, it.code) }
    fun action() = redirect(start(), "/login").use { response ->
      assertEquals(200, response.code)
      assertEquals(listOf("stage=next; Path=/login; Secure"), response.headers("Set-Cookie"))
      requireNotNull(Regex("""action="([^"]+)"""").find(response.body!!.string())).groupValues[1]
    }
    val first = action()
    val followed = requireNotNull(gateway.request(post(first)))
    redirect(followed, "/next").use { assertEquals(307, it.code) }
    val second = action()
    time = 10_000L
    assertThrows(IllegalArgumentException::class.java) { gateway.request(post(second)) }
    val third = action()
    gateway.close()
    assertThrows(IllegalArgumentException::class.java) { gateway.request(post(third)) }
  }

  @Test fun lockedSubmitMustNotFallThroughToBrowserWithoutAnAuthorizedBody() =
    withServer(submit = true) { web, _, transport ->
      val request = resource("$forum/test-login", "POST", mapOf("Origin" to forum))
      assertEquals(502, transport.intercept(request)?.statusCode)
      assertEquals(0, web.requestCount)
    }

  @Test fun noSecondDeliveryOnLostResponseFromReusedConnection() =
    withServer(submit = true) { web, gateway, transport ->
      web.enqueue(MockResponse().setBody("ready"))
      transport.intercept(resource("$forum/prepare"))!!.data.bufferedReader().use { it.readText() }
      web.takeRequest()
      val url = "$forum/write"
      assertEquals(id, gateway.stage(forum, packet(id, url)))
      web.enqueue(MockResponse().setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.DISCONNECT_AFTER_REQUEST))
      web.enqueue(MockResponse().setBody("must not retry"))
      val request = upload(id, url)
      assertEquals(502, transport.intercept(request)?.statusCode)
      val sent = web.takeRequest()
      assertEquals(1, sent.sequenceNumber)
      assertArrayEquals(bytes, sent.body.readByteArray())
      assertEquals(502, transport.intercept(request)?.statusCode)
      assertEquals(2, web.requestCount)
    }

  @Test fun twoPostsOnOneConnectionRecordOneHandshakeAndTwoHttpResponses() =
    // The fixture substitutes its own TLS factory. Emit the same diagnostic
    // callback only at real TLS completion, never at connection acquisition.
    withServer(onHandshake = { recordEchHandshake(it, encrypted = true) }) { web, gateway, transport ->
      val before = ReadNetworkDiagnostics.snapshot().lastOrNull()
      for ((index, key) in listOf(id, other).withIndex()) {
        val target = "$forum/process"
        web.enqueue(MockResponse().setBody("ok"))
        assertEquals(key, gateway.stage(forum, packet(key, target)))
        val response = requireNotNull(transport.intercept(upload(key, target)))
        assertEquals(200, response.statusCode)
        assertEquals("ok", response.data.bufferedReader().use { it.readText() })
        assertEquals(index, web.takeRequest(3, TimeUnit.SECONDS)?.sequenceNumber)
      }
      val events = ReadNetworkDiagnostics.snapshot().asReversed().takeWhile { it !== before }.map { it.fields }
      assertEquals(1, events.count { it["phase"] == "ech-end" && it["outcome"] == "success" })
      assertEquals(2, events.count {
        it["phase"] == "response-headers" && it["resource"] == "forum-post" && it["status"] == 200
      })
    }

  @Test fun sendsChromiumCookiesAndExactBytesOnlyOnceWithNoInternalMarkers() =
    withServer { web, gateway, transport ->
      for ((origin, code) in listOf(cdk to 200, forum to 307)) {
        val target = "$origin/process"
        web.enqueue(MockResponse().setResponseCode(code).addHeader("Location", "/other").setBody("ok"))
        val request = resource(target, "POST", mapOf(
          "Origin" to origin, "X-WZ-Body" to id, "Cookie" to "a=1", "Content-Type" to "application/octet-stream",
          "Proxy-Authorization" to "untrusted", "X-WZ-Test" to "private", "X-Requested-With" to "XMLHttpRequest"
        ))
        assertEquals(id, gateway.stage(origin, packet(id, target)))
        val result = requireNotNull(transport.intercept(request))
        assertEquals(if (code == 307) 502 else 200, result.statusCode)
        if (code == 200) assertEquals("!$id", gateway.stage(origin, packet(id, target)))
        result.data.close()
        val sent = web.takeRequest()
        assertEquals("POST", sent.method)
        assertEquals("/process", sent.path)
        assertEquals("a=1", sent.getHeader("Cookie"))
        assertEquals("application/octet-stream", sent.getHeader("Content-Type"))
        assertEquals("XMLHttpRequest", sent.getHeader("X-Requested-With"))
        for (name in listOf("X-WZ-Body", UPLOAD_SINGLE_SHOT_HEADER, "X-WZ-Test", "Proxy-Authorization")) {
          assertNull(sent.getHeader(name))
        }
        assertArrayEquals(bytes, sent.body.readByteArray())
        assertEquals(502, transport.intercept(request)?.statusCode)
      }
      assertEquals(2, web.requestCount)
    }

  @Test fun largeUploadReachesTheServerOnceWithAllPartsInOrder() =
    withServer { web, gateway, transport ->
      val url = "$forum/upload"
      val body = ByteArray(4 * 1024 * 1024 + 3) { (it / 65536 + it % 113).toByte() }
      web.enqueue(MockResponse().setBody("ok"))
      assertEquals(id, gateway.stage(forum, packet(id, url, body.copyOfRange(0, 65536), last = false)))
      val response = CompletableFuture.supplyAsync { transport.intercept(upload(id, url)) }
      for (offset in 65536 until body.size step 65536) {
        val end = minOf(offset + 65536, body.size)
        val ack = CompletableFuture<String>()
        val part = packet(id, url, body.copyOfRange(offset, end), offset = offset, last = end == body.size)
        assertNull(gateway.stage(forum, part) { ack.complete(it) })
        assertEquals(id, ack.get(5, TimeUnit.SECONDS))
      }
      val result = requireNotNull(response.get(5, TimeUnit.SECONDS))
      assertEquals(200, result.statusCode)
      result.data.close()
      val large = web.takeRequest()
      assertEquals("/upload", large.path)
      assertNull(large.getHeader("X-WZ-Body"))
      assertArrayEquals(body, large.body.readByteArray())
      assertEquals(502, transport.intercept(upload(id, url))?.statusCode)
      assertEquals(1, web.requestCount)
    }

  @Test fun logoutWindowsAreBoundToTheirOwnEndpointsAndOneStagedBody() {
    val ns = "https://www.nodeseek.com"
    val yh = "https://www.yaohuo.me"
    val signOut = "$ns/api/account/signOut"
    val form = "$yh/myfile.aspx?siteid=1000"
    for ((source, url) in listOf(ns to signOut, yh to form)) {
      val gateway = WebViewGateway(setOf(source), WebViewPurpose.LOGOUT)
      val data = if (source == ns) byteArrayOf() else "field=value".toByteArray()
      val headers = mapOf("Origin" to source, "X-WZ-Body" to id, "X-CSRF-Challenge" to "simple-token",
        "Cookie" to "a=1", "X-Other" to "ignore", "Content-Type" to "application/x-www-form-urlencoded")
      val write = resource(url, "POST", headers)
      assertThrows(IllegalArgumentException::class.java) { gateway.request(write) }
      for (bad in listOf("$source/other", "$url#x", "$url&x=1", if (source == ns) form else signOut)) {
        assertEquals("!$id", gateway.stage(source, packet(id, bad, data)))
        assertThrows(IllegalArgumentException::class.java) { gateway.request(resource(bad, "POST", headers)) }
      }
      if (source == ns) {
        assertEquals(id, gateway.stage(source, packet(id, url, bytes)))
        assertThrows(IllegalArgumentException::class.java) { gateway.request(write) }
      }
      assertEquals(id, gateway.stage(source, packet(id, url, data)))
      val sent = requireNotNull(gateway.request(write))
      assertEquals("a=1", sent.header("Cookie"))
      assertEquals(if (source == ns) "simple-token" else null, sent.header("X-CSRF-Challenge"))
      assertEquals("1", sent.header(UPLOAD_SINGLE_SHOT_HEADER))
      assertNull(sent.header("X-WZ-Body"))
      assertNull(sent.header("X-Other"))
      assertArrayEquals(data, Buffer().also { sent.body!!.writeTo(it) }.readByteArray())
      assertThrows(IllegalArgumentException::class.java) { gateway.request(write) }
    }
  }

  @Test fun onlyTheExpectedReadCanFollowAFormLogoutAndNoRemoteResponseCanForgeIt() {
    val site = "https://www.yaohuo.me"
    val gateway = WebViewGateway(setOf(site), WebViewPurpose.LOGOUT)
    val path = "$site/myfile.aspx?siteid=1000"
    val login = "$site/waplogin.aspx?siteid=1000"
    assertEquals(id, gateway.stage(site, packet(id, path)))
    val original = requireNotNull(gateway.request(upload(id, path)))
    fun next(status: Int, location: String) = Response.Builder().request(original).protocol(Protocol.HTTP_2)
      .code(status).message("redirect").header("Location", location).body("".toResponseBody()).build().use {
        gateway.nextRead(original, it)
      }
    for (status in listOf(301, 302, 303)) assertEquals(login, next(status, "/waplogin.aspx?siteid=1000").toString())
    for (status in listOf(307, 308, 409)) assertNull(next(status, login))
    for (invalid in listOf("$site/other", "$login&siteid=2", "$forum/login", "//$site.invalid/", path)) {
      assertNull(next(302, invalid))
    }
    assertEquals("GET", gateway.request(resource(login))?.method)
    assertThrows(IllegalArgumentException::class.java) { gateway.request(resource("$site/other")) }
    withServer(submit = true) { web, _, transport ->
      web.enqueue(MockResponse().setResponseCode(409).addHeader("X-WZ-Next-Get", "$forum/other"))
      val response = requireNotNull(transport.intercept(resource("$forum/start")))
      assertEquals(409, response.statusCode)
      assertNull(response.responseHeaders.header("X-WZ-Next-Get"))
      response.data.close()
    }
  }

  @Test fun isolatedSubmitAllowsOnlyFirstPartyRequestsAndRedactsDiagnostics() =
    withServer(submit = true) { web, locked, transport ->
      val target = "$forum/test-login"
      for (denied in listOf(
        resource(target, main = true), resource("$cdk/"), resource(target, "DELETE"),
        resource(target, "POST", mapOf("Origin" to cdk))
      )) assertEquals(502, transport.intercept(denied)?.statusCode)
      assertEquals(0, web.requestCount)
      web.enqueue(MockResponse().setBody("ok"))
      val before = requireNotNull(transport.intercept(resource("$forum/test-preparation")))
      assertEquals(200, before.statusCode)
      before.data.close()
      assertEquals("/test-preparation", web.takeRequest().path)
      web.enqueue(MockResponse().setBody("ok").setResponseCode(200))
      assertEquals(other, locked.stage(forum, packet(other, target)))
      val entry = resource(target, "POST", mapOf("Origin" to forum, "X-WZ-Body" to other, "X-CSRF-Token" to "test"))
      val after = requireNotNull(transport.intercept(entry))
      after.data.close()
      assertEquals(200, after.statusCode)
      val submitted = web.takeRequest()
      assertEquals("test", submitted.getHeader("X-CSRF-Token"))
      assertNull(submitted.getHeader("X-WZ-Body"))
      assertArrayEquals(bytes, submitted.body.readByteArray())
      assertEquals(502, transport.intercept(entry)?.statusCode)
      assertEquals(2, web.requestCount)
      val events = ReadNetworkDiagnostics.snapshot().map { it.fields }
      for (kind in listOf("login-prepare", "login-submit")) {
        assertTrue(events.any { it["resource"] == kind && it["status"] == 200 })
      }
      assertFalse(events.any { it.values.contains("test") || it.values.contains(target) })
    }
}
