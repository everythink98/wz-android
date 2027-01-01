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
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.IntConsumer;
import java.util.function.IntSupplier;

/**
 * Optional, foreground-only observation of this WebView provider's capabilities.
 * Local handshakes only, no page content, trust override, persistence or external target.
 * A missing or inconsistent sample cannot veto a request or disable real ECH.
 */
public final class WebViewCapabilities implements AutoCloseable {
    public static final int UNKNOWN = -1;
    // The native flags are defined in core/webview_capabilities.hpp.
    private static final int ALPS_MASK = 8 | 16;     // legacy or absent
    private static final int GROUP_MASK = 32 | 64;  // absent or supported without an initial share
    private static final int PADDING = 128;
    private static final int NEEDS_PADDING_SAMPLE = 256;
    private static final int KNOWN_MASK = 0b111 | ALPS_MASK | GROUP_MASK | PADDING;
    private static final int MAX_SAMPLES = 32;
    private final Activity owner;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean closed = new AtomicBoolean();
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
            SecureRandom random = new SecureRandom();
            int value = consensus(() -> test.measure(random));
            test.main.post(() -> {
                if (test.closed.get()) return;
                test.close();
                if (!activity.isFinishing() && !activity.isDestroyed()) listener.accept(value);
            });
        });
        return test;
    }

    public static boolean isKnown(int value) {
        return (value & ~KNOWN_MASK) == 0 && (value & ALPS_MASK) != ALPS_MASK &&
                (value & GROUP_MASK) != GROUP_MASK;
    }

    private static boolean pending(int value) {
        return (value & (PADDING | NEEDS_PADDING_SAMPLE)) == NEEDS_PADDING_SAMPLE &&
                isKnown(value & ~NEEDS_PADDING_SAMPLE);
    }

    /** Require stable capabilities throughout and three informative padding observations.
     * An oversized random offer counts for the other capabilities only. */
    public static int consensus(IntSupplier sample) {
        int base = UNKNOWN, confirmed = UNKNOWN, count = 0;
        for (int i = 0; i < MAX_SAMPLES; i++) {
            int value = sample.getAsInt();
            if (!isKnown(value) && !pending(value)) return UNKNOWN;
            int options = value & ~(PADDING | NEEDS_PADDING_SAMPLE);
            if (i != 0 && base != options) return UNKNOWN;
            base = options;
            if ((value & NEEDS_PADDING_SAMPLE) != 0) continue;
            if (count != 0 && value != confirmed) return UNKNOWN;
            confirmed = value;
            if (++count == 3) return confirmed;
        }
        // Keep the stable preferences for this foreground session, but don't cache
        // a guess about padding. A future foreground observation can try again.
        return base | NEEDS_PADDING_SAMPLE;
    }

    /** Zero selects the baseline TLS preferences. Actual ECH is determined by authenticated DNS and TLS. */
    public static int preferences(int observed) {
        if (pending(observed)) return observed & ~NEEDS_PADDING_SAMPLE;
        return isKnown(observed) ? observed : 0;
    }

    private void open(String url) {
        if (closed.get() || owner.isDestroyed() || owner.isFinishing()) return;
        try {
            if (view == null) view = new WebView(owner);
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

    private int measure(SecureRandom random) {
        if (Looper.myLooper() == Looper.getMainLooper() || closed.get()) return UNKNOWN;
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByAddress(new byte[]{127,0,0,1}))) {
            listener = server;
            if (closed.get()) return UNKNOWN;
            server.setSoTimeout(1800);
            // A long SNI can push every sample past the padding window. Keep
            // each loopback name short and independent (over 67 random bits).
            StringBuilder label = new StringBuilder(13);
            for (int i = 0; i < 13; i++) label.append(Character.forDigit(random.nextInt(36), 36));
            String name = label + ".localhost";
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
