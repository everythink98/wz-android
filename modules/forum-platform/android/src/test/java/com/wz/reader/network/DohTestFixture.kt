package com.wz.reader

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.SocketFactory
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.Buffer
import okio.ByteString.Companion.decodeBase64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull

// Exercise the socket dialer independently of browser framing.
internal abstract class SocketFixtureGateway(host: String = "challenges.cloudflare.com") : DohWebGateway(host) {
  final override fun serve(
    target: ProxyTarget, client: Socket, pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int,
    accept: () -> Unit, connect: () -> GatewayHandshake
  ) {
    val handshake = connect()
    handshake.first.resolution.currentEch()
    accept()
    serve(target, handshake, client, pool, idleTimeoutMs)
  }
  abstract fun serve(
    target: ProxyTarget, connection: GatewayHandshake, client: Socket,
    pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int
  )
}

internal fun RequestDiagnosticTag.matches(fields: Map<String, Any>) =
  fields["appSessionId"] == appSessionId && fields["traceId"] == traceId && fields["requestId"] == requestId

internal fun DohResolver.addresses(host: String, port: Int = 80): Sequence<InetAddress> =
  relayCandidates(host, port, port == 443).map { it.addresses.single() }

abstract class DohTestFixture {
  // Only the fake challenge host may pass raw tunnel bytes in relay tests.
  internal val testGateway = object : SocketFixtureGateway("example.invalid") {
    override fun serve(
      target: ProxyTarget, connection: GatewayHandshake, client: Socket,
      pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int
    ): Nothing = error("Unexpected connection to a regular site")
  }
  internal val host = "forum.example"
  internal val profile = EncryptedDnsProfile("https://resolver.example/dns-query".toHttpUrl())
  internal val unknownConfig = byteArrayOf(0, 4, 17, 17, 0, 0)

  internal fun CountDownLatch.reached() = check(await(5, TimeUnit.SECONDS))
  internal fun <T> background(work: () -> T) = FutureTask(work).also { Thread(it).start() }

  internal fun answerFor(q: ByteArray, ip: Int = 2, ech: Boolean = false) = when (q[q.size - 3].toInt()) {
    DohMessage.A -> answer(q, byteArrayOf(93, 90, 80, ip.toByte()))
    DohMessage.HTTPS -> if (ech) answer(q, service(unknownConfig)) else answer(q)
    else -> answer(q)
  }

  internal fun twoAddressResolver() = resolver { q ->
    if (q.contentEquals(DohMessage.query(host, DohMessage.A))) {
      answer(q, byteArrayOf(93, 90, 80, 1), byteArrayOf(93, 90, 80, 2))
    } else answer(q)
  }

  internal fun answer(query: ByteArray, vararg data: ByteArray): ByteArray {
    val out = Buffer().writeShort(0).writeShort(0x8180).writeShort(1).writeShort(data.size)
      .writeInt(0).write(query, 12, query.size - 12)
    for (bytes in data) {
      out.writeShort(0xc00c).write(query, query.size - 4, 4)
        .writeInt(2).writeShort(bytes.size).write(bytes)
    }
    return out.readByteArray()
  }

  internal fun service(config: ByteArray) = Buffer()
    .writeShort(1).writeByte(0)
    .writeShort(1).writeShort(3).writeByte(2).writeUtf8("h2")
    .writeShort(5).writeShort(config.size).write(config)
    .readByteArray()

  internal fun resolver(
    now: () -> Long = { 0L },
    age: String? = null,
    network: () -> Long? = { null },
    cancelled: CountDownLatch? = null,
    reply: (ByteArray) -> ByteArray
  ): DohResolver {
    val client = OkHttpClient.Builder().eventListener(object : EventListener() {
      override fun canceled(call: Call) { cancelled?.countDown() }
    }).addInterceptor { chain ->
      val request = chain.request()
      assertEquals("GET", request.method)
      assertEquals("resolver.example", request.url.host)
      assertEquals("application/dns-message", request.header("Accept"))
      assertNull(request.header("Cookie"))
      assertNull(request.header("Authorization"))
      val query = requireNotNull(request.url.queryParameter("dns")?.decodeBase64()).toByteArray()
      Response.Builder().request(request).protocol(Protocol.HTTP_2).code(200).message("OK")
        .header("Content-Type", "application/dns-message")
        .apply { if (age != null) header("Age", age) }
        .body(reply(query).toResponseBody()).build()
    }.build()
    return DohResolver(profile, client, network, now)
  }

  internal fun MockWebServer.startHttps(vararg names: String): HandshakeCertificates {
    val cert = HeldCertificate.Builder().apply {
      names.forEach { addSubjectAlternativeName(it) }
    }.build()
    useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
    start(InetAddress.getLoopbackAddress(), 0)
    return HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
  }

  internal fun fixtureSockets(
    web: MockWebServer, attempts: MutableList<String>, firstPort: Int? = null, onAttempt: (Int) -> Unit = {}
  ) =
    object : SocketFactory() {
      override fun createSocket() = object : Socket(Proxy.NO_PROXY) {
        private var peer: InetAddress? = null
        override fun getInetAddress(): InetAddress? = peer ?: super.getInetAddress()
        override fun connect(endpoint: SocketAddress, timeout: Int) {
          attempts.add(requireNotNull((endpoint as InetSocketAddress).address.hostAddress))
          onAttempt(timeout)
          peer = endpoint.address
          if (attempts.last().startsWith("127.")) throw IOException("No relay in fixture")
          val port = if (firstPort != null && attempts.size == 1) firstPort else web.port
          super.connect(InetSocketAddress(InetAddress.getLoopbackAddress(), port), timeout)
        }
      }
      override fun createSocket(host: String, port: Int) = error("unexpected DNS")
      override fun createSocket(ip: InetAddress, port: Int) = error("unexpected socket")
      override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int) = error("unexpected DNS")
      override fun createSocket(ip: InetAddress, port: Int, local: InetAddress, localPort: Int) = error("unexpected socket")
    }

  internal fun alias(name: String = "cdn.example") = byteArrayOf(0, 0) + targetName(name)

  internal fun targetName(name: String = "cdn.example"): ByteArray = Buffer().apply {
    name.split('.').forEach { writeByte(it.length).writeUtf8(it) }
    writeByte(0)
  }.readByteArray()

  internal fun OkHttpClient.Builder.shutdownOnSecondExchange(): OkHttpClient.Builder {
    val count = AtomicInteger()
    return addNetworkInterceptor { chain ->
      if (count.incrementAndGet() == 2) shutdownHttp2(requireNotNull(chain.connection()))
      chain.proceed(chain.request())
    }
  }

  internal fun shutdownHttp2(connection: okhttp3.Connection) {
    // End the pooled session after acquisition but before the stream is written.
    val field = connection.javaClass.getDeclaredField("http2Connection").apply { isAccessible = true }
    (field.get(connection) as okhttp3.internal.http2.Http2Connection)
      .shutdown(okhttp3.internal.http2.ErrorCode.NO_ERROR)
  }
}

// Isolated OkHttp fixture for socket-level tests with a test CA and a local peer.
internal fun verificationClient(route: EchTransport): okhttp3.OkHttpClient {
  val base = OkHttpClient()
  val tls = EchSocketFactory(base.sslSocketFactory, ::recordEchHandshake) { route }
  return base.newBuilder()
    .addInterceptor(DohCallScope)
    .addInterceptor { chain ->
      val owner = RouteConnections.ownerOf(chain.call())
      if (chain.request().url.isHttps && owner.ech === route) DohCallScope.select(owner, chain.request().url)
      chain.proceed(chain.request())
    }
    .addInterceptor(SingleShotUploadInterceptor())
    .addNetworkInterceptor(SingleShotUploadNetworkGuard())
    .addNetworkInterceptor(DohCallScope.beforeSend)
    .sslSocketFactory(tls, requireNotNull(base.x509TrustManager))
    .hostnameVerifier(DohCallScope.originVerifier(base.hostnameVerifier))
    .proxy(java.net.Proxy.NO_PROXY)
    .dns(object : okhttp3.Dns {
      override fun lookup(hostname: String) = DohCallScope.lookup(route.dns, hostname)
    })
    .followRedirects(false)
    .followSslRedirects(false)
    // Chromium reads the stream after intercept() returns. A whole-call deadline
    // cuts off even a progressing script, including time spent queued in WebView.
    .readTimeout(14, java.util.concurrent.TimeUnit.SECONDS)
    .build()
}
