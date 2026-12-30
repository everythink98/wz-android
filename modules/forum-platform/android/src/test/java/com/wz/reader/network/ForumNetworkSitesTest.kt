package com.wz.reader

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.*
import org.junit.Test

class ForumNetworkSitesTest {
  private val sites = ForumNetworkSites(arrayOf(
    arrayOf("x", "www.x.example", "x.example", "false", "", ""),
    arrayOf("y", "y.example", "y.example", "true", "verify.y.example", "account.y.example")
  ))

  @Test fun newReadSourceHasRecoveryAndDiagnosticsWithoutAnAccount() {
    assertEquals("x.example", sites.readDomain("x"))
    assertEquals("x", sites.identify("Images.X.example"))
    assertNull(sites.identify("evilx.example"))
    assertNull(sites.identify("www.x.example.invalid"))
    assertNull(sites.login("https://www.x.example"))
    assertNull(sites.cookieOwner("www.x.example"))
    assertThrows(IllegalArgumentException::class.java) { sites.session("x") }
    assertThrows(IllegalArgumentException::class.java) { sites.readDomain("unsupported") }
  }

  @Test fun exactPermissionScopesAreIndependentOfForumRecognition() {
    assertEquals("y", sites.login("https://y.example"))
    assertTrue(sites.allowsDocument(setOf("https://y.example", "https://verify.y.example")))
    assertFalse(sites.allowsDocument(setOf("https://y.example", "https://www.x.example")))
    assertFalse(sites.allowsDocument(setOf("https://account.y.example")))
    assertEquals("y", sites.cookieOwner("account.y.example"))
    assertNull(sites.cookieOwner("verify.y.example"))
    for (host in listOf("sibling.y.example", "y.example:444", "image.example", "evily.example", "y.example.fake")) {
      assertNull(sites.login("https://$host"))
      assertNull(sites.cookieOwner(host))
      assertFalse(sites.allowsDocument(setOf("https://$host")))
    }
  }

  @Test fun compiledCatalogRestrictsCredentialAndDocumentBridges() {
    for (source in forumSites.sources) {
      val domain = forumSites.readDomain(source)
      assertEquals(source, forumSites.identify(domain))
      assertNull(managedCookieSource("https://sibling.$domain/".toHttpUrl()))
      assertNull(managedCookieSource("https://$domain:8443/".toHttpUrl()))
      assertNull(WebViewGateway.forWindow("submit", true, setOf("https://sibling.$domain"), null))
    }
    assertNotNull(WebViewGateway.forWindow("document", false, setOf("https://cdk.linux.do", "https://linux.do"), null))
    assertNull(WebViewGateway.forWindow("document", false, setOf("https://linux.do", "https://www.nodeseek.com"), null))
    assertNull(WebViewGateway.forWindow("submit", true, setOf("https://cdk.linux.do"), null))
    assertNull(WebViewGateway.forWindow("logout", true, setOf("https://github.com"), null))
  }
}
