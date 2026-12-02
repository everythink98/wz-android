package com.wz.reader

import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaProxyAdmissionTest {
  @Test fun ordinaryForumRequestsAndIdleMediaShareAnHttpUpstream() = verifyTraffic("http")
  @Test fun ordinaryForumRequestsAndIdleMediaShareASocks5Upstream() = verifyTraffic("socks5")

  private fun verifyTraffic(protocol: String) {
    val loopback = InetAddress.getByName("127.0.0.1")
    val host = "reader.example.invalid"
    val certificate = HeldCertificate.Builder().addSubjectAlternativeName(host).build()
    val trusted = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
    val web = MockWebServer()
    web.useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory(), false)
    web.start(loopback, 0)
    repeat(3) { web.enqueue(MockResponse().setBody("offline fixture")) }
    val upstream = ServerSocket(0, 4, loopback)
    val relay = LocalNetworkProxyServer(NetworkProxyProfile(protocol, "127.0.0.1", upstream.localPort, null, null))
    val workers = Executors.newCachedThreadPool()
    val tunnels = (1..2).map {
      workers.submit {
        upstream.accept().use { incoming ->
          incoming.soTimeout = 10_000
          val input = DataInputStream(incoming.getInputStream())
          val output = incoming.getOutputStream()
          if (protocol == "http") {
            assertTrue(readHeaderBlock(input).startsWith("CONNECT $host:443 HTTP/1.1"))
            output.write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
          } else {
            assertEquals(5, input.readUnsignedByte())
            input.readFully(ByteArray(input.readUnsignedByte()))
            output.write(byteArrayOf(5, 0))
            output.flush()
            assertEquals(0x05010003, input.readInt())
            val target = ByteArray(input.readUnsignedByte()).also(input::readFully)
            assertEquals(host, target.toString(Charsets.US_ASCII))
            assertEquals(443, input.readUnsignedShort())
            output.write(byteArrayOf(5, 0, 0, 1, 127, 0, 0, 1, 0, 0))
          }
          output.flush()
          Socket(loopback, web.port).use { destination -> pipeBoth(incoming, destination, workers, 20_000) }
        }
      }
    }
    fun trustFixture(builder: OkHttpClient.Builder) = builder
      .sslSocketFactory(trusted.sslSocketFactory(), trusted.trustManager).callTimeout(8, TimeUnit.SECONDS).build()
    val media = trustFixture(NetworkProxyRuntime.configureMediaClient(OkHttpClient.Builder()))
    val forum = trustFixture(NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()))
    fun fetch(client: OkHttpClient, path: String): Int {
      client.newCall(Request.Builder().url("https://$host/$path").build()).execute().use { response ->
        assertEquals(Protocol.HTTP_2, response.protocol)
        assertEquals("offline fixture", response.body!!.string())
      }
      return requireNotNull(web.takeRequest(1, TimeUnit.SECONDS)).sequenceNumber
    }
    try {
      relay.start()
      NetworkProxyRuntime.setLocalProxyPort(relay.port)
      assertEquals(0, fetch(media, "first-image"))
      Thread.sleep(media.pingIntervalMillis + 250L)
      assertEquals(0, fetch(forum, "topic"))
      assertEquals(1, fetch(media, "next-image"))
      media.connectionPool.evictAll()
      forum.connectionPool.evictAll()
      tunnels.forEach { it.get(3, TimeUnit.SECONDS) }
    } finally {
      media.connectionPool.evictAll()
      forum.connectionPool.evictAll()
      NetworkProxyRuntime.blockNetworkRequests()
      relay.stop()
      upstream.close()
      web.close()
      workers.shutdownNow()
    }
  }
}
