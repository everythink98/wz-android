package com.wz.reader

import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.junit.Assert.*
import org.junit.Test

class YaohuoVerificationCookiesTest {
  private val entry = "https://www.yaohuo.me/bbs/book_view_mod.aspx?action=go&id=123&siteid=1000&classid=177&lpage=1"
  private val login = "sidyaohuo=test-account"
  private val session = "ASP.NET_SessionId=test-only; Path=/; HttpOnly"
  private val writes = mutableListOf<String>()
  private val reports = mutableListOf<Map<String, Any>>()
  private var current = login

  private fun receive(
    url: String = entry,
    location: String? = url + "&pwdStatus=success",
    cookies: List<String> = listOf(session),
    sent: String = login
  ) {
    val request = Request.Builder().url(url).header("Cookie", sent).header("Sec-Fetch-Dest", "document")
    if (location != null) request.post("".toRequestBody())
    val response = Response.Builder().protocol(Protocol.HTTP_1_1).request(request.build())
      .code(if (location == null) 200 else 302).message("fixture")
    if (location != null) response.header("Location", location)
    cookies.forEach { response.addHeader("Set-Cookie", it) }
    YaohuoVerificationCookies(
      reader = { current },
      writer = { _, values ->
        writes.addAll(values)
        CookieResponseBatch(values.size).apply { repeat(values.size) { complete(true) } }
      },
      report = { reports.add(it) }
    ).receive(response.build())
  }

  @Test fun appliesScopedSessionUpdatesBeforeTheNextEditRead() {
    receive(cookies = listOf(session, "sidyaohuo=other; Path=/", "sidwww=other; Path=/"))
    assertEquals(listOf(session), writes)
  }

  @Test fun acceptsTheVerificationCookieEvenIfTheSiteSetsAnExpiry() {
    val verification = "proof=test-only; Path=/; Max-Age=60; HttpOnly"
    receive(cookies = listOf(verification))
    assertEquals(listOf(verification), writes)
    assertEquals("persistent", reports.single()["cookieLifetime"])
    assertEquals("applied", reports.single()["cookieResult"])
    assertFalse(reports.toString().contains("test-only"))
    assertFalse(reports.toString().contains("test-account"))
  }

  @Test fun ordinaryPageLoadsAndUnrelatedResponsesCannotChangeTheJar() {
    receive(location = null)
    receive(cookies = listOf("proof=test-only; Domain=example.org; Path=/"))
    receive(cookies = listOf("proof=test-only; Path=/other"))
    receive(cookies = listOf("sidwww=other; Path=/", "sidyaohuo=other; Path=/"))
    assertTrue(writes.isEmpty())
  }

  @Test fun onlyMatchingOwnerActionsCanApplyPasswordVerification() {
    val delete = entry.replace("book_view_mod", "book_view_del")
    val end = entry.replace("book_view_mod", "book_view_end").replace("action=go", "action=go&tops=2")
    receive(delete, location = end + "&pwdStatus=success")
    receive(end, location = end.replace("tops=2", "tops=1") + "&pwdStatus=success")
    receive(delete.replace("book_view_del", "book_re_del"))
    receive("https://www.yaohuo.me/bbs/book_re_del.aspx?format=json")
    assertTrue(writes.isEmpty())
    receive(delete)
    receive(end)
    assertEquals(listOf(session, session), writes)
  }

  @Test fun neverAppliesAnotherAccountsResponseOrUntrustedRedirects() {
    receive(entry.replace("www.yaohuo.me", "example.com"))
    receive(entry.replace("book_view_mod.aspx", "book_view.aspx"))
    receive(location = entry.replace("123", "456") + "&pwdStatus=success")
    receive(location = entry + "&pwdStatus=error")
    receive(location = entry + "&pwdStatus=success&id=123")
    receive(sent = "")
    current = "sidyaohuo=other"
    receive()
    assertTrue(writes.isEmpty())
  }
}
