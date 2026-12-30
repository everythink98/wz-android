package com.wz.reader

import java.io.Closeable
import java.io.IOException
import java.util.concurrent.TimeUnit

// Only fixed roles cross the diagnostic boundary. Never retain a URL, query or header.
internal class WebPageTiming(
  private val resource: String,
  private val report: (Map<String, Any>) -> Unit = ReadNetworkDiagnostics::record,
  private val connection: String? = null
) {
  private val started = System.nanoTime()

  fun mark(phase: String, route: String? = null, attempt: Int? = null, status: Int? = null, page: String = resource) {
    val failed = phase.endsWith("-failed") || route == "page-error"
    report(buildMap {
      put("operation", "request")
      put("source", "linuxdo")
      put("phase", phase)
      put("resource", page)
      put("callId", opaqueNetworkIdentity(this@WebPageTiming))
      put("outcome", if (failed) "failure" else "success")
      put("elapsedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started))
      connection?.let { put("connectionId", it) }
      route?.let { put("webRoute", it) }
      attempt?.let { put("attempt", it) }
      status?.let { put("status", it) }
    })
  }

  fun document(destination: String?): WebPageTiming? =
    if (destination == "document") WebPageTiming(resource, report, connection) else null

  fun headers(status: Int) = mark("response-headers", status = status)
  fun end() = mark("response-body-end")
  fun failed() = mark("response-failed")

  companion object {
    val roles = mapOf(
      "credit.linux.do" to "credit-page", "connect.linux.do" to "connect-page",
      "cdk.linux.do" to "cdk-page", "linux.do" to "forum-page"
    )
    fun connection(host: String, socket: Any): WebPageTiming? =
      roles[host]?.let { WebPageTiming(it, connection = opaqueNetworkIdentity(socket)) }
  }
}

// A visible window owns only its interest in the next origin's shared DoH queries.
// No origin connection, cookie read or OAuth request is initiated here.
internal class LinuxDoNavigation(
  private val dns: () -> DohResolver? = { NetworkProxyRuntime.currentEchTransport()?.dns },
  private val report: (Map<String, Any>) -> Unit = ReadNetworkDiagnostics::record
) : Closeable {
  private class Visit(val timing: WebPageTiming, val lookup: DohQueries.Lookup?)
  private val visits = mutableMapOf<String, Visit>()
  private val nextHosts = mapOf("credit-page" to "connect.linux.do", "cdk-page" to "linux.do")
  private val stages = setOf("page-nav", "page-start", "page-end", "page-error", "page-return")

  @Synchronized
  fun open(id: String, entry: String) {
    val next = nextHosts[entry]
    if (next == null && entry != "forum-page") return
    close(id)
    val visit = Visit(WebPageTiming(entry, report), next?.let { dns()?.newLookup() })
    visits[id] = visit
    try {
      if (next != null) {
        visit.lookup?.resolve(next, DohMessage.HTTPS)
        visit.lookup?.startAddresses(next)
      }
    } catch (_: IOException) {
      visit.lookup?.cancel()
    }
    visit.timing.mark("webview-route", "page-open")
  }

  @Synchronized
  fun record(id: String, resource: String, action: String) {
    if (action !in stages || resource !in WebPageTiming.roles.values) return
    visits[id]?.timing?.mark("webview-route", action, page = resource)
  }

  @Synchronized
  fun close(id: String) {
    val visit = visits.remove(id) ?: return
    visit.lookup?.cancel()
    visit.timing.mark("webview-route", "page-close")
  }

  @Synchronized
  override fun close() {
    visits.values.forEach { it.lookup?.cancel() }
    visits.clear()
  }
}
