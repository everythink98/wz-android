package com.wz.reader;

import java.io.IOException;
import java.net.Socket;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.Headers;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.internal.concurrent.Task;
import okhttp3.internal.concurrent.TaskQueue;
import okhttp3.internal.concurrent.TaskRunner;
import okhttp3.internal.http2.ErrorCode;
import okhttp3.internal.http2.Header;
import okhttp3.internal.http2.Http2Connection;
import okhttp3.internal.http2.Http2Stream;
import okhttp3.internal.http2.Settings;
import okio.BufferedSink;
import okio.Okio;

// Only the browser-facing codec is pinned to OkHttp 4.12. The selected Call
// owns upstream negotiation, max concurrent streams, flow control and GOAWAY.
final class GatewayHttp2 extends Http2Connection.Listener {
  private final String host;
  private final Call.Factory calls;
  private final WebPageTiming timing;
  private final GatewayExchangePolicy policy;
  private final Http2Connection browser;
  private final Map<Http2Stream, Call> active = new HashMap<>();

  // OkHttp's listener has no downstream RST_STREAM callback. Keep a call
  // cancellable until its response body finishes, even after execute() returns.
  private static final long CHECK_NANOS = TimeUnit.MILLISECONDS.toNanos(100);
  private final TaskQueue resets = TaskRunner.INSTANCE.newQueue();
  private final Task checkResets = new Task("gateway stream cancellation", true) {
    @Override public long runOnce() {
      List<Call> cancelled = new ArrayList<>();
      synchronized (active) {
        if (active.isEmpty()) return -1L;
        for (Map.Entry<Http2Stream, Call> entry : active.entrySet()) {
          if (!entry.getKey().isOpen() || !policy.isRouteActive()) cancelled.add(entry.getValue());
        }
      }
      for (Call call : cancelled) call.cancel();
      return CHECK_NANOS;
    }
  };

  private GatewayHttp2(String name, Socket client, Call.Factory calls,
      GatewayExchangePolicy policy, WebPageTiming timing) throws IOException {
    host = name;
    this.calls = calls;
    this.timing = timing;
    this.policy = policy;
    browser = new Http2Connection.Builder(false, TaskRunner.INSTANCE)
        .socket(client, "gateway browser").listener(this).build();
  }

  static void serve(String name, Socket client, Call.Factory calls,
      GatewayExchangePolicy policy, WebPageTiming timing) throws IOException {
    GatewayHttp2 gateway = new GatewayHttp2(name, client, calls, policy, timing);
    try (Http2Connection browser = gateway.browser) {
      // Streams run on the codec's listener queue. The owner stays here until
      // the browser disconnects, including while other streams are still busy.
      browser.setSettings(new Settings().set(Settings.MAX_CONCURRENT_STREAMS, 64));
      browser.getReaderRunnable().invoke();
    } finally {
      gateway.resets.shutdown();
      List<Call> pending;
      synchronized (gateway.active) { pending = new ArrayList<>(gateway.active.values()); }
      for (Call call : pending) call.cancel();
    }
  }

  private static List<Header> fields(int status, Headers headers) {
    List<Header> result = new ArrayList<>(headers.size() + 1);
    result.add(new Header(":status", Integer.toString(status)));
    for (int i = 0; i < headers.size(); i++) {
      result.add(new Header(headers.name(i).toLowerCase(Locale.ROOT), headers.value(i)));
    }
    return result;
  }

  private static void error(Http2Stream request, String status) throws IOException {
    request.writeHeaders(Arrays.asList(new Header(":status", status),
        new Header("content-length", "0"), new Header("cache-control", "no-store")), true, true);
  }

  @Override public void onStream(Http2Stream stream) throws IOException {
    Headers headers = stream.takeHeaders();
    String method = headers.get(":method");
    if (!GatewayHttpPolicy.accepts(host, headers)) {
      error(stream, "421");
      stream.getSource().close();
      return;
    }
    if (!GatewayHttpPolicy.allowed(method)) {
      error(stream, "405");
      stream.getSource().close();
      return;
    }

    WebPageTiming document = timing == null ? null : timing.document(headers.get("sec-fetch-dest"));
    boolean sentHeaders = false;
    Call call = null;
    try {
      stream.readTimeout().timeout(60, TimeUnit.SECONDS);
      stream.writeTimeout().timeout(60, TimeUnit.SECONDS);
      if (!stream.isOpen()) return;
      if (!policy.isRouteActive()) {
        retireBeforeSend(stream, document);
        return;
      }
      Request request = BrowserExchange.request(host, method, headers.get(":path"), headers,
          stream.getSource(), true, policy, null);
      call = calls.newCall(request);
      synchronized (active) {
        if (!stream.isOpen()) return;
        active.put(stream, call);
        if (active.size() == 1) resets.schedule(checkResets, CHECK_NANOS);
      }
      if (!policy.isRouteActive()) {
        retireBeforeSend(stream, document);
        return;
      }
      try (Response response = call.execute()) {
        if (!policy.isRouteActive()) throw new IOException("Gateway retired");
        Headers result = BrowserExchange.responseHeaders(response.code(), response.headers());
        boolean empty = !BrowserExchange.hasBody(method, response.code());
        if (document != null) document.headers(response.code());
        sentHeaders = true;
        stream.writeHeaders(fields(response.code(), result), empty, true);
        if (!empty) {
          BufferedSink body = Okio.buffer(stream.getSink());
          BrowserExchange.copyResponse(response, body, false, policy);
          // An upstream failure must reset the browser stream, never send a
          // successful END_STREAM for an incomplete response.
          body.close();
        }
        if (document != null) document.end();
      }
    } catch (IOException | IllegalStateException failure) {
      if (call != null) call.cancel();
      if (document != null) document.failed();
      if (!stream.isOpen()) return;
      if (sentHeaders) stream.closeLater(ErrorCode.CANCEL);
      else error(stream, "502");
    } finally {
      synchronized (active) { active.remove(stream); }
      stream.getSource().close();
    }
  }

  private void retireBeforeSend(Http2Stream stream, WebPageTiming document) throws IOException {
    browser.shutdown(ErrorCode.NO_ERROR);
    if (document != null) document.failed();
    error(stream, "502");
  }
}
