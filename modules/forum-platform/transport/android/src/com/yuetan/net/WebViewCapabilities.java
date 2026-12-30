package com.yuetan.net;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.DataInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.IntConsumer;

/**
 * Optional, foreground-only observation of this WebView provider's capabilities.
 * One local handshake, no page content, trust override, persistence or external target.
 * A missing or inconsistent sample cannot veto a request or disable real ECH.
 */
public final class WebViewCapabilities implements AutoCloseable {
    public static final int UNKNOWN = -1;
    // The native flags are defined in core/webview_capabilities.hpp.
    private static final int KNOWN_MASK = 0b111;
    private final Activity owner;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean closed = new AtomicBoolean();
    private final String name = UUID.randomUUID().toString().replace("-", "") + ".localhost";
    private volatile ServerSocket listener;
    private volatile Socket client;
    private WebView view;

    private WebViewCapabilities(Activity activity) { owner = activity; }

    /** Start on the main thread. Run only before installing any custom WebView proxy.
     * Close the returned handle on owner destruction. The listener runs on the main thread. */
    public static WebViewCapabilities observe(Activity activity, Executor background, IntConsumer listener) {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("main thread required");
        WebViewCapabilities test = new WebViewCapabilities(activity);
        background.execute(() -> {
            int value = test.measure();
            test.main.post(() -> {
                if (test.closed.get()) return;
                test.close();
                if (!activity.isFinishing() && !activity.isDestroyed()) listener.accept(value);
            });
        });
        return test;
    }

    public static boolean isKnown(int value) {
        return (value & ~KNOWN_MASK) == 0;
    }

    public static int consensus(int first, int second, int third) {
        return isKnown(first) && first == second && first == third ? first : UNKNOWN;
    }

    /** Zero selects the baseline TLS preferences. Actual ECH is determined by authenticated DNS and TLS. */
    public static int preferences(int observed) {
        return isKnown(observed) ? observed : 0;
    }

    private void open(String url) {
        if (closed.get() || owner.isDestroyed() || owner.isFinishing()) return;
        try {
            view = new WebView(owner);
            view.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return true; }
                @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                    if (!closed.get() && r.isForMainFrame() && "GET".equals(r.getMethod())
                            && url.equals(r.getUrl().toString())) return null;
                    return new WebResourceResponse("text/plain", "UTF-8", null);
                }
            });
            view.loadUrl(url);
        } catch (RuntimeException | LinkageError unavailable) {
            stopIO();
        }
    }

    private int measure() {
        if (Looper.myLooper() == Looper.getMainLooper() || closed.get()) return UNKNOWN;
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByAddress(new byte[]{127,0,0,1}))) {
            listener = server;
            if (closed.get()) return UNKNOWN;
            server.setSoTimeout(1800);
            String url = "https://" + name + ":" + server.getLocalPort() + "/";
            main.post(() -> open(url));
            try (Socket s = server.accept()) {
                client = s;
                if (closed.get() || !s.getInetAddress().isLoopbackAddress()) return UNKNOWN;
                s.setSoTimeout(900);
                DataInputStream data = new DataInputStream(s.getInputStream());
                byte[] header = new byte[5];
                data.readFully(header);
                int size = ((header[3] & 255) << 8) | (header[4] & 255);
                if (header[0] != 22 || size < 4 || size > 16384) return UNKNOWN;
                byte[] record = Arrays.copyOf(header, size + 5);
                try {
                    data.readFully(record, 5, size);
                    return Transport.localCapabilities(record, name);
                } finally {
                    Arrays.fill(record, (byte) 0);
                }
            }
        } catch (IOException | RuntimeException | LinkageError unavailable) {
            return UNKNOWN;
        } finally {
            listener = null;
            client = null;
        }
    }

    private void stopIO() {
        Socket s = client;
        ServerSocket server = listener;
        try { if (s != null) s.close(); } catch (IOException ignored) { }
        try { if (server != null) server.close(); } catch (IOException ignored) { }
    }

    @Override public void close() {
        if (!closed.compareAndSet(false, true)) return;
        stopIO();
        if (Looper.myLooper() == Looper.getMainLooper()) release();
        else main.post(this::release);
    }

    private void release() {
        if (view != null) {
            view.stopLoading();
            view.destroy();
            view = null;
        }
    }
}
