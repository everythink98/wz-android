package com.wz.reader;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import okhttp3.EventListener;
import okhttp3.Interceptor;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.internal.connection.RealCall;
import okhttp3.internal.http.BridgeInterceptor;
import okhttp3.internal.http.RealInterceptorChain;

/**
 * OkHttp 4.12 adapter. Run the caller's cookie jar and per-hop policies before
 * the selected transport. Running a replacement as an OkHttp network interceptor
 * would already have opened a second TLS connection in ConnectInterceptor.
 * RN sets the effective CookieJar and progress observer after our builder hook.
 */
final class GatewayChain {
  private GatewayChain() {}

  static RealCall call(Interceptor.Chain chain) throws IOException {
    if (!(chain.call() instanceof RealCall)) throw new IOException("Unsupported HTTP caller");
    return (RealCall) chain.call();
  }

  // Keep the OkHttp 4.12 internal getter here with the rest of the versioned adapter.
  static EventListener listener(Interceptor.Chain chain) throws IOException {
    return call(chain).getEventListener$okhttp();
  }

  static Response exchange(Interceptor.Chain outer, Request request, Interceptor socketPolicy,
      Interceptor transport) throws IOException {
    OkHttpClient client = call(outer).getClient();
    List<Interceptor> stages = new ArrayList<>();
    stages.add(new BridgeInterceptor(client.cookieJar()));
    for (Interceptor stage : client.networkInterceptors()) {
      // The selected transport validates its pinned plan at dispatch. Only a
      // platform exchange exposes an OkHttp socket to this policy.
      if (stage != socketPolicy) stages.add(stage);
    }
    stages.add(transport);
    return new RealInterceptorChain((RealCall) outer.call(), stages, 0, null, request,
        outer.connectTimeoutMillis(), outer.readTimeoutMillis(), outer.writeTimeoutMillis())
        .proceed(request);
  }
}
