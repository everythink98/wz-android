package com.wz.reader

import java.io.IOException
import java.net.ProtocolException
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.Request
import okhttp3.Response

/** A selection belongs to one hop. It is never inherited by a redirect. */
internal class GatewayPlan(
  val owner: RouteConnections,
  val target: ProxyTarget,
  val answer: DohResolver.Resolution?,
  val deadlineNanos: Long = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(30),
  val network: Long = NetworkProxyRuntime.activeNetworkHandle(),
  val browser: Boolean = false,
  val idleTimeoutMs: Int = 30_000,
  val priority: GatewayAdmission.Priority = GatewayAdmission.Priority.FOREGROUND
) {
  val encrypted = answer?.currentEch() != null
  val literal = ':' in target.host || target.host.all { it.isDigit() || it == '.' }
  val epoch = LinuxDoCookieResponses.store.connectionEpoch()

  fun remainingMs(): Int {
    val left = deadlineNanos - System.nanoTime()
    if (left <= 0) throw java.net.SocketTimeoutException("请求已超时")
    return java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(left).coerceIn(1, Int.MAX_VALUE.toLong()).toInt()
  }

  fun check(url: HttpUrl) {
    owner.checkSend(url.host)
    if (network != NetworkProxyRuntime.activeNetworkHandle()) throw IOException("默认网络已切换")
    if (!url.isHttps || url.host != target.host || url.port != target.port ||
      owner.dns !== answer?.dns || (answer != null && !answer.matches(url.host, url.port)) ||
      (answer?.currentEch() != null) != encrypted
    ) throw ProtocolException("网络连接与本次解析不一致")
  }
}

internal fun interface GatewaySender {
  fun send(request: Request, plan: GatewayPlan, caller: Call): Response
}

internal class GatewayDispatch(private val sender: GatewaySender, private val lane: Lane = Lane.FORUM) : Interceptor {
  enum class Lane { FORUM, MEDIA, BROWSER }

  private fun priority(request: Request): GatewayAdmission.Priority {
    if (lane == Lane.FORUM || (request.method != "GET" && request.method != "HEAD")) return GatewayAdmission.Priority.FOREGROUND
    if (lane == Lane.BROWSER && (request.header("Sec-Fetch-Dest") == "document" ||
        request.tag(WebViewPurpose::class.java)?.locked == true)) return GatewayAdmission.Priority.FOREGROUND
    return GatewayAdmission.Priority.BACKGROUND
  }

  override fun intercept(chain: Interceptor.Chain): Response {
    val initial = chain.request()
    // Development requests, cleartext and upgraded sockets are not HTTP-over-TLS exchanges.
    if (!initial.url.isHttps || isLocalDevHost(initial.url.host)) return chain.proceed(initial)
    val call = GatewayChain.call(chain)
    if (call.forWebSocket) return chain.proceed(initial)
    if (initial.header("Upgrade") != null) throw ProtocolException("普通请求不支持协议升级")
    val owner = RouteConnections.ownerOf(call)
    val client = call.client
    val timeout = chain.readTimeoutMillis().takeIf { it > 0 } ?: 30_000
    val deadline = RouteConnections.deadline(call, timeout)
    val network = NetworkProxyRuntime.activeNetworkHandle()
    var request = initial
    var previous: Response? = null
    for (hop in 0..20) {
      val url = request.url
      if (chain.call().isCanceled()) throw IOException("请求已取消")
      owner.checkSend(url.host)
      val result = DohCallScope.gatewayHop(owner, url, deadline) { selected ->
        val plan = GatewayPlan(owner, ProxyTarget(url.host, url.port), selected, deadline, network,
          browser = lane == Lane.BROWSER, idleTimeoutMs = timeout, priority = priority(request))
        val hopRequest = request.newBuilder().tag(GatewayPlan::class.java, plan).build()
        GatewayChain.exchange(chain, hopRequest, DohCallScope.beforeSend) { step ->
          val wire = step.request()
          plan.check(wire.url)
          if (step.call().isCanceled()) throw IOException("请求已取消")
          sender.send(wire, plan, step.call())
        }
      }
      val response = if (previous == null) result else result.newBuilder().priorResponse(previous).build()
      val next = try {
        if (client.followRedirects) redirect(response) else null
      } catch (e: IOException) {
        response.close()
        throw e
      }
      if (next == null) return response
      response.close()
      previous = response.newBuilder().body(null).build()
      request = next
    }
    throw ProtocolException("重定向次数过多")
  }

  // Explicit one-hop sends leave browser navigation to Chromium. For native reads
  // repeat the caller's per-hop policies. Never retry on an HTTP error or lost reply.
  private fun redirect(response: Response): Request? {
    if (!response.isRedirect) return null
    val request = response.request
    val url = request.url
    val location = response.header("Location") ?: return null
    val next = url.resolve(location) ?: return null
    if (!next.isHttps || isLocalDevHost(next.host) || next.username.isNotEmpty() || next.password.isNotEmpty()) {
      throw ProtocolException("不支持的重定向目标")
    }
    val builder = request.newBuilder().url(next)
    if (request.method !in setOf("GET", "HEAD")) {
      if (response.code == 307 || response.code == 308 || request.body?.isOneShot() == true) return null
      builder.get().removeHeader("Transfer-Encoding").removeHeader("Content-Length").removeHeader("Content-Type")
    }
    if (url.host != next.host || url.port != next.port) {
      builder.removeHeader("Authorization").removeHeader("Cookie").removeHeader("Host")
    }
    return builder.build()
  }
}
