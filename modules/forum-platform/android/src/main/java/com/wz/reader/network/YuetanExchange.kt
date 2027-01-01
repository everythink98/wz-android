package com.wz.reader

import com.yuetan.net.ProxyEndpoint
import com.yuetan.net.Transport
import java.io.Closeable
import java.io.IOException
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.SocketTimeoutException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLHandshakeException
import okhttp3.Call
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response

// The gateway can retire an operation independently of its outer OkHttp call.
internal class GatewayCanceled(message: String = "网络请求已取消") : InterruptedIOException(message)

internal fun Transport.Failure.asNetworkException(): IOException = when {
  code == "TIMEOUT" -> SocketTimeoutException("网络请求超时").apply { initCause(this@asNetworkException) }
  code == "TLS_READ" || code == "TLS_WRITE" -> this
  code.startsWith("TLS_") || code.startsWith("ECH_") ->
    SSLHandshakeException("安全连接失败").apply { initCause(this@asNetworkException) }
  else -> this
}

internal fun GatewayPlan.openUpload(body: RequestBody?, permit: GatewayAdmission.Permit, stopped: () -> Boolean) =
  YuetanUpload.open(body, permit, streamUnknown = browser, prepareUntil = deadlineNanos, canceled = stopped)

// One owner per published read generation. Fixed proxies get separate engines.
// An unsupported route is never retried on a different transport.
internal class YuetanEngine(
  private val owner: RouteConnections,
  private val preferences: () -> Int,
  private val onHandshake: (String, String) -> Unit,
  private val systemDns: Dns = Dns.SYSTEM
) : Closeable {
  private val transports = mutableMapOf<Pair<Long, Proxy>, Transport>()
  private val admission = GatewayAdmission()
  private val platform = lazy {
    OkHttpSingleExchange.install(OkHttpClient.Builder())
      .followRedirects(false).followSslRedirects(false).build()
  }

  fun prepare(request: Request, outer: Call): GatewayOperation {
    val plan = request.tag(GatewayPlan::class.java) ?: throw IOException("缺少目标解析")
    if (plan.owner !== owner) throw IOException("线路已切换")
    val attempt = Attempt(plan, request, outer)
    return GatewayOperation(attempt::execute, attempt::cancel)
  }

  private inner class Attempt(
    private val plan: GatewayPlan, private val request: Request, private val outer: Call
  ) {
    private val canceled = AtomicBoolean()
    @Volatile private var abort: (() -> Unit)? = null

    fun cancel() {
      canceled.set(true)
      abort?.invoke()
    }

    private fun stopped() = canceled.get() || outer.isCanceled() || !owner.isCurrent()

    private fun checkActive() {
      if (stopped()) throw GatewayCanceled()
      plan.check(request.url)
    }

    private fun bind(action: () -> Unit) {
      abort = action
      if (stopped()) {
        action()
        throw GatewayCanceled()
      }
    }

    // Platform DNS can block beyond the caller's deadline. It may resolve only
    // the selected proxy endpoint or an origin on the system route.
    private fun lookup(host: String, timing: GatewayTiming?): List<ByteArray> {
      val task = FutureTask {
        timing?.enter(GatewayStage.DNS)
        systemDns.lookup(host)
      }
      bind { task.cancel(true) }
      try {
        timing?.enter(GatewayStage.DNS_QUEUE)
        lookups.execute(task)
        val ips = task.get(plan.remainingMs().toLong(), TimeUnit.MILLISECONDS)
        timing?.enter(GatewayStage.PREPARE)
        if (ips.isEmpty()) throw java.net.UnknownHostException("系统解析无可用地址")
        timing?.resolved(ips)
        return ips.map(InetAddress::getAddress)
      } catch (error: ExecutionException) {
        throw error.cause as? IOException ?: IOException("系统解析失败", error.cause)
      } catch (_: TimeoutException) {
        throw SocketTimeoutException("系统解析超时")
      } catch (_: CancellationException) {
        throw GatewayCanceled("系统解析已取消")
      } finally {
        task.cancel(true)
        lookups.remove(task)
      }
    }

    private fun engine(proxy: Proxy): Transport {
      val key = plan.network to proxy
      synchronized(transports) { transports[key]?.let { return it } }
      val endpoint = if (proxy == Proxy.NO_PROXY) null else {
        val addr = proxy.address() as? InetSocketAddress ?: throw IOException("代理地址无效")
        val kind = when (proxy.type()) {
          Proxy.Type.HTTP -> ProxyEndpoint.Kind.HTTP
          Proxy.Type.SOCKS -> ProxyEndpoint.Kind.SOCKS5
          else -> throw IOException("不支持的代理")
        }
        val configured = (owner as? RouteConnections.LocalRelay)?.nativeProxy
        if (configured != null && configured.server === proxy) configured.endpoint()
        else ProxyEndpoint(kind, addr.port, byteArrayOf(), byteArrayOf())
      }
      return endpoint.use {
        checkActive()
        synchronized(transports) {
          transports[key]?.let { return@synchronized it }
          if (transports.size >= 8) throw IOException("当前线路代理数量过多")
          (if (endpoint == null) Transport() else Transport(endpoint)).also { transports[key] = it }
        }
      }
    }

    // DNS-name verification in the native engine deliberately excludes IP SANs.
    // Select a platform exchange before sending anything for a literal IP.
    private fun literal(proxy: Proxy): Response {
      if (plan.encrypted) throw IOException("不支持的加密目标")
      val client = platform.value.newBuilder().proxy(proxy)
        .readTimeout(plan.idleTimeoutMs.toLong(), TimeUnit.MILLISECONDS)
        .writeTimeout(plan.idleTimeoutMs.toLong(), TimeUnit.MILLISECONDS)
        .callTimeout(plan.remainingMs().toLong(), TimeUnit.MILLISECONDS).build()
      val call = client.newCall(request)
      bind(call::cancel)
      checkActive()
      return call.execute()
    }

    // No permit or upload stream is held during the optional wait. This is a
    // hint, never a lease. The full key must still match at actual submission.
    private fun considerIdleConnection(transport: Transport) {
      val answer = plan.answer ?: return
      if (answer.pending?.isDone != false || answer.echStatus == DohEchStatus.TIMEOUT) return
      val timing = answer.siblingTiming(plan.network) ?: return
      val budget = GatewayReuse.waitMs(timing, plan.remainingMs()) {
        transport.idleSetupMs(
          plan.target.host, plan.target.port, answer.addresses.map(InetAddress::getAddress),
          answer.currentEch(), plan.connectionScope(), preferences()
        )
      }
      if (budget > 0) {
        answer.awaitSupplement(budget)
        checkActive()
      }
    }

    private fun cancellation(error: IOException, failure: Transport.Failure?): GatewayCancelReason? {
      return when {
        error.isNetworkTimeout() || (failure != null && failure.code != "CANCELED") -> null
        plan.network != NetworkProxyRuntime.activeNetworkHandle() -> GatewayCancelReason.NETWORK
        !owner.isCurrent() -> GatewayCancelReason.ROUTE
        outer.isCanceled() -> GatewayCancelReason.CALLER
        canceled.get() -> GatewayCancelReason.RETIRED
        failure != null -> GatewayCancelReason.TRANSPORT
        Thread.currentThread().isInterrupted -> GatewayCancelReason.INTERRUPTED
        else -> null
      }
    }

    fun execute(): Response {
      if (plan.literal || plan.browser || owner is RouteConnections.Probe) return exchange(null)
      val tag = request.tag(RequestDiagnosticTag::class.java)
      if (tag == null && outer.request().tag(ImageDiagnosticTag::class.java) == null) return exchange(null)
      val timing = GatewayTiming()
      var reason: GatewayCancelReason? = null
      var failure: Transport.Failure? = null
      try {
        return exchange(timing)
      } catch (error: IOException) {
        failure = error as? Transport.Failure ?: error.cause as? Transport.Failure
        reason = cancellation(error, failure)
        throw error
      } finally {
        timing.record(tag, outer, reason, failure)
      }
    }

    private fun exchange(timing: GatewayTiming?): Response {
      try {
        if (stopped()) throw GatewayCanceled()
        val upstream = plan.upstream(request.url)
        timing?.upstream = upstream
        val proxy = upstream.proxy
        val host = plan.target.host
        if (plan.literal) return literal(proxy)
        val path = YuetanMessage.path(request)
        val headers = YuetanMessage.fields(request)
        val fixed = when {
          proxy != Proxy.NO_PROXY -> {
            // The proxy resolves the origin. Only its own addresses belong to this connection plan.
            val addr = proxy.address() as? InetSocketAddress ?: throw IOException("代理地址无效")
            addr.address?.let {
              timing?.resolved(listOf(it))
              listOf(it.address)
            } ?: lookup(addr.hostString, timing)
          }
          plan.answer != null -> null
          owner.usesSystemRoute -> lookup(host, timing)
          else -> throw IOException("未取得目标地址")
        }
        val transport = engine(proxy)
        if (fixed == null && request.method == "POST" && owner !is RouteConnections.Probe) {
          considerIdleConnection(transport)
        }
        timing?.enter(GatewayStage.ADMISSION)
        val permit = admission.acquire(plan.priority, plan.deadlineNanos, ::stopped)
        var handedOff = false
        try {
          timing?.enter(GatewayStage.PREPARE)
          checkActive()
          val answer = plan.answer
          val upload = plan.openUpload(request.body, permit, ::stopped)
          val budgetMs: Int
          val call = try {
            checkActive()
            val pending = if (fixed == null) answer?.pending?.takeUnless {
              it.getNow(null) is DohResolver.Supplement.Answer
            } else null
            val addresses = fixed ?: requireNotNull(answer).let {
              (if (pending == null) it.available() else it.addresses).map(InetAddress::getAddress)
            }
            val ech = answer?.currentEch()
            val scope = plan.connectionScope()
            val capabilities = preferences()
            budgetMs = plan.remainingMs()
            val payload = Transport.Request(
              host, plan.target.port, addresses, ech, scope, capabilities,
              request.method, path, headers, upload.stream, upload.length,
              budgetMs, plan.idleTimeoutMs, false
            )
            val exchange = if (pending == null) transport.newCall(payload) else
              transport.newCall(payload, pending.thenApply { result ->
                (result as? DohResolver.Supplement.Answer)?.addresses?.map(InetAddress::getAddress)?.toTypedArray()
              })
            exchange.also {
              bind(it::cancel)
              checkActive()
            }
          } catch (error: Throwable) {
            upload.close()
            throw error
          }
          // A response can be closed while its producer or JNI worker is still alive.
          // From execute() onward Transport releases the permit, even on rejection.
          timing?.executing(budgetMs)
          handedOff = true
          val result = try {
            call.execute(permit::close, timing != null)
          } finally {
            timing?.transport = call.timing()
          }
          try {
            timing?.headers(result.reused)
            checkActive()
            val status = plan.handshake(result.ech)
            if (!result.reused) onHandshake(host, status)
            if (owner is RouteConnections.Probe && plan.encrypted && status != "ACCEPTED" && status != "UPDATED")
              throw SSLHandshakeException("站点未接受 ECH")
            if (fixed == null && owner !is RouteConnections.Probe && answer != null)
              result.verifiedPeer?.let(answer::preferVerifiedPeer)
            return YuetanMessage.response(request, result.status, result.protocol, result.headers, result.body)
          } catch (error: Throwable) {
            result.close()
            throw error
          }
        } finally {
          if (!handedOff) permit.close()
        }
      } catch (error: Transport.Failure) {
        if (!error.mayHaveSent && error.code == "CONNECT_FAILED")
          plan.answer?.let { it.dns.discardFailedAddresses(it.available()) }
        throw error.asNetworkException()
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        throw InterruptedIOException("网络请求中断")
      } catch (e: RejectedExecutionException) {
        throw IOException("系统解析繁忙", e)
      } catch (e: LinkageError) {
        throw IOException("无法加载网络传输组件", e)
      } catch (e: RuntimeException) {
        throw IOException("网络传输失败", e)
      }
    }
  }

  override fun close() {
    val list = synchronized(transports) { transports.values.toList().also { transports.clear() } }
    admission.close()
    if (platform.isInitialized()) platform.value.connectionPool.evictAll()
    list.forEach(Transport::close)
  }

  companion object {
    private val lookups = ThreadPoolExecutor(4, 4, 15, TimeUnit.SECONDS, ArrayBlockingQueue(32),
      { r -> Thread(r, "YuetanSystemDns").apply { isDaemon = true } }).apply { allowCoreThreadTimeOut(true) }
  }
}
