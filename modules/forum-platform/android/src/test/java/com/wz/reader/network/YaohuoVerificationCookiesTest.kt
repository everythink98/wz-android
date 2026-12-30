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
  private val topic = "https://www.yaohuo.me/bbs-123.html"
  private val replySession = "$session; Secure"
  private val writes = mutableListOf<String>()
  private val reports = mutableListOf<Map<String, Any>>()
  private var current = login

  private fun receive(
    url: String = entry,
    location: String? = url + "&pwdStatus=success",
    cookies: List<String> = listOf(session),
    sent: String = login,
    cache: String = "no-cache",
    type: String = "text/html; charset=utf-8",
    status: Int = if (location == null) 200 else 302,
    accepted: Boolean = true,
    json: Boolean = false,
    plan: GatewayPlan? = null
  ) {
    val request = Request.Builder().url(url).header("Cookie", sent).header("Sec-Fetch-Dest", "document")
      .header("Cache-Control", cache).tag(GatewayPlan::class.java, plan)
    if (json) request.removeHeader("Sec-Fetch-Dest").header("Accept", "application/json")
    if (location != null) request.post("".toRequestBody())
    val response = Response.Builder().protocol(Protocol.HTTP_1_1).request(request.build())
      .code(status).header("Content-Type", type).message("fixture")
    if (location != null) response.header("Location", location)
    cookies.forEach { response.addHeader("Set-Cookie", it) }
    YaohuoVerificationCookies(
      reader = { current },
      writer = { _, values ->
        writes.addAll(values)
        CookieResponseBatch(values.size).apply { repeat(values.size) { complete(accepted) } }
      },
      report = { reports.add(it) }
    ).receive(response.build())
  }

  @Test fun verificationCookieDiagnosticsFollowTheResponseRequest() {
    receive(cookies = emptyList())
    val plan = GatewayPlan(RouteConnections.NoAppOverride(), ProxyTarget("www.yaohuo.me", 443), null, network = 0L)
    receive(cookies = emptyList(), plan = plan)
    assertEquals(listOf("okhttp", "yuetan"), reports.map { it["cookieTransport"] })
  }

  @Test fun freshReplyFormEstablishesOnlyTheMissingSessionForTheCurrentLogin() {
    receive(topic, null, listOf(replySession, "sidyaohuo=other; Path=/", "GUID=other; Path=/"), cache = "no-cache, no-store")
    assertEquals(listOf(replySession), writes)
    assertEquals("session", reports.single()["cookieLifetime"])
    assertEquals("applied", reports.single()["cookieResult"])
    assertFalse(reports.toString().contains("test-only"))
    assertFalse(reports.toString().contains("test-account"))
  }

  @Test fun privateReplyFormsCanStartTheSessionButReadingAMessageCannot() {
    val detail = "https://www.yaohuo.me/bbs/messagelist_view.aspx?types=0&id=41&page=1"
    val compose = "https://www.yaohuo.me/bbs/messagelist_add.aspx?touserid=9"
    receive(detail, null, listOf(replySession))
    receive(detail.replace("id=41", "id=41&id=1"), null, listOf(replySession), cache = "no-cache, no-store")
    receive(compose.replace("9", "0"), null, listOf(replySession), cache = "no-cache, no-store")
    assertTrue(writes.isEmpty())
    for (page in listOf(detail, compose)) {
      receive(page, null, listOf(replySession), cache = "no-cache, no-store")
      assertEquals("notifications", reports.last()["cookieEndpoint"])
    }
    assertEquals(listOf(replySession, replySession), writes)
  }

  @Test fun actionPagesAndReadOnlyTokenEndpointsEstablishTheSameMissingSession() {
    val origin = "https://www.yaohuo.me"
    for (path in listOf("/bbs-123.html?_=1797614503378", "/bbs/book_re.aspx?id=123&classid=177&tofloor=1",
      "/bbs/book_view_add.aspx?classid=177", "/bbs/book_view_addvote.aspx?classid=177",
      "/bbs/book_view_sendmoney.aspx?classid=177", "/bbs/book_view_addurl.aspx?classid=177&num=2",
      "/bbs/book_view_addfile.aspx?classid=177", "/bbs/book_view_mod.aspx?action=go&id=123&siteid=1000&classid=177&lpage=1")) {
      writes.clear()
      receive(origin + path, null, listOf(replySession), cache = "no-store")
      assertEquals(path, listOf(replySession), writes)
    }
    for (path in listOf("/bbs/favlist.aspx?action=csrftoken&siteid=1000&_=1797614503378",
      "/bbs/messagelist_del.aspx?action=csrftoken")) {
      writes.clear()
      receive(origin + path, null, listOf(replySession), cache = "no-store", type = "application/json", json = true)
      assertEquals(path, listOf(replySession), writes)
    }
  }

  @Test fun tokenResponsesAreBoundToTheReadOnlyActionAndFormat() {
    val origin = "https://www.yaohuo.me/bbs/"
    for (path in listOf("messagelist_del.aspx?action=clear", "messagelist_del.aspx?action=csrftoken&id=42",
      "favlist.aspx?action=csrftoken&siteid=1", "favlist.aspx?action=csrftoken&action=delete&siteid=1000",
      "book_re_del.aspx?format=json")) {
      receive(origin + path, null, listOf(replySession), cache = "no-store", type = "application/json", json = true)
    }
    receive(origin + "messagelist_del.aspx?action=csrftoken", null, listOf(replySession), cache = "no-store")
    receive(origin + "book_view_del.aspx?action=go&id=123&siteid=1000&classid=177&lpage=1",
      null, listOf(replySession), cache = "no-store")
    assertTrue(writes.isEmpty())
  }

  @Test fun browsingForeignPagesAndRejectedFormLoadsDoNotCreateReplySessions() {
    receive(topic, null, listOf(replySession))
    val fresh = "no-cache, no-store"
    for (url in listOf(topic.replace("https", "http"), topic.replace("www.yaohuo.me", "example.com"),
      "$topic?view=other", topic.replace("123", "0"), entry.replace("book_view_mod", "book_view_end"))) {
      receive(url, null, listOf(replySession), cache = fresh)
    }
    receive(topic, null, listOf(replySession), cache = fresh, status = 403)
    receive(topic, null, listOf(replySession), cache = fresh, type = "application/json")
    receive(topic, null, listOf(replySession), sent = "", cache = fresh)
    current = "sidyaohuo=other"
    receive(topic, null, listOf(replySession), cache = fresh)
    assertTrue(writes.isEmpty())
  }

  @Test fun replyFormCannotBroadenOrOverwriteSessionCookies() {
    val fresh = "no-cache, no-store"
    for (cookie in listOf(session, "$replySession; Domain=yaohuo.me", "$replySession; Max-Age=60",
      replySession.replace("Path=/", "Path=/bbs"), replySession.replace("HttpOnly", "Other"))) {
      receive(topic, null, listOf(cookie), cache = fresh)
    }
    val previous = "$login; ASP.NET_SessionId=existing"
    current = previous
    receive(topic, null, listOf(replySession), sent = previous, cache = fresh)
    receive(topic, null, listOf(replySession), cache = fresh)
    assertTrue(writes.isEmpty())
  }

  @Test fun failedReplySessionWriteStopsBeforeSubmittingTheForm() {
    assertThrows(java.io.IOException::class.java) {
      receive(topic, null, listOf(replySession), cache = "no-cache, no-store", accepted = false)
    }
    assertEquals("write_failed", reports.single()["cookieResult"])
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
    receive(location = entry.replace("www.yaohuo.me", "example.com") + "&pwdStatus=success")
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
