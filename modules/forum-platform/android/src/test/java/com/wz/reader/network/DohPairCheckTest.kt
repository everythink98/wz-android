package com.wz.reader

import java.io.IOException
import java.net.UnknownHostException
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DohPairCheckTest : DohTestFixture() {
  private val target = "https://crypto.cloudflare.com/cdn-cgi/trace"
  private val encrypted = "tls=TLSv1.3\nsni=encrypted\n"

  @Test fun ordinaryHttpsIsNotEvidenceForAnEchPair() {
    val dns = resolver { answerFor(it) }
    try {
      assertFalse(confirmDohPair(dns, { error("Missing ECH must stop before HTTP") }, {}))
      assertNull(dns.resolve("crypto.cloudflare.com").currentEch())
    } finally {
      dns.close()
    }
  }

  @Test fun privateAnswerCannotReachDiagnosticHost() {
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() == DohMessage.A) answer(q, byteArrayOf(127, 0, 0, 1))
      else answerFor(q, ech = true)
    }
    try {
      assertThrows(UnknownHostException::class.java) {
        confirmDohPair(dns, { error("Private peer must stop before HTTP") }, {})
      }
    } finally {
      dns.close()
    }
  }

  @Test fun exportsOneAnonymousCallBeforeSendingForCancellation() {
    val dns = resolver { answerFor(it, ech = true) }
    try {
      var calls = 0
      val ok = confirmDohPair(dns, { call ->
        call.cancel()
        calls++
        assertFalse(call.isExecuted())
        val request = call.request()
        assertEquals("GET", request.method)
        assertEquals(target, request.url.toString())
        assertNull(request.body)
        assertNull(request.header("Cookie"))
        assertNull(request.header("Authorization"))
        assertNull(request.header("Proxy-Authorization"))
      }, {})
      assertFalse(ok)
      assertEquals(1, calls)
    } finally {
      dns.close()
    }
  }

  @Test fun staleProbeStopsBeforeResolution() {
    val dns = resolver { error("Unexpected DNS lookup") }
    try {
      val error = assertThrows(IOException::class.java) {
        confirmDohPair(dns, { error("Unexpected HTTP") }, { throw IOException("retired") })
      }
      assertEquals("retired", error.message)
    } finally {
      dns.close()
    }
  }

  @Test fun rechecksCandidateAfterPublishingCall() {
    val dns = resolver { answerFor(it, ech = true) }
    try {
      var retired = false
      val error = assertThrows(IOException::class.java) {
        confirmDohPair(dns, { call ->
          retired = true
          call.cancel()
        }, { if (retired) throw IOException("retired") })
      }
      assertEquals("retired", error.message)
    } finally {
      dns.close()
    }
  }

  @Test fun requireOneUnambiguousTraceOnTheExpectedTlsConnection() {
    assertTrue(verified(encrypted))
    assertTrue(verified("h=crypto.cloudflare.com\r\nsni=encrypted\r\ntls=TLSv1.3\r\n"))
    assertFalse(verified("sni=encrypted\n"))
    assertFalse(verified("tls=TLSv1.3\nsni=plaintext\n"))
    assertFalse(verified("tls=TLSv1.2\nsni=encrypted\n"))
    assertFalse(verified(encrypted + "sni=plaintext\n"))
    assertFalse(verified(encrypted + "tls=TLSv1.3\n"))
    assertFalse(verified(encrypted + "x".repeat(4096)))
    assertFalse(verified(encrypted, code = 302))
    assertFalse(verified(encrypted, url = "https://example.invalid/cdn-cgi/trace"))
    assertTrue(verified(encrypted, negotiated = "UPDATED"))
    for (state in listOf("FALLBACK", "UNSUPPORTED", "PLAIN", "CONFIG_TIMEOUT", null)) {
      assertFalse(verified(encrypted, negotiated = state))
    }
  }

  private fun verified(
    trace: String, code: Int = 200, url: String = target, negotiated: String? = "ACCEPTED"
  ): Boolean = Response.Builder()
    .request(Request.Builder().url(url).build())
    .protocol(Protocol.HTTP_2).code(code).message("diagnostic")
    .body(trace.toResponseBody()).build().use { confirmsEncryptedTrace(it, negotiated) }
}
