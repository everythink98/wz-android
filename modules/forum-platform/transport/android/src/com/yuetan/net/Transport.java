package com.yuetan.net;

import android.os.ParcelFileDescriptor;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** One engine owns its connection pool. Execute and read on a background thread. */
public final class Transport implements AutoCloseable {
    static { System.loadLibrary("yuetan"); }

    private static native long createEngine();
    private static native long createProxyEngine(int kind, int port,
                                                 byte[] username, byte[] password);
    static native int localCapabilities(byte[] record, String localName);
    private static native void closeEngine(long engine);
    private static native void stopCall(long engine, long id);
    private static native void finishAddresses(long engine, long id, byte[][] batch);
    private static native int idleSetup(long engine, String host, int port, byte[][] addresses,
            byte[] config, String scope, int capabilities);
    private static native String runExchange(long engine, long id, String host, int port,
            byte[][] addresses, byte[] config, String scope, int capabilities, String method,
            String path, String[] headers, long length, int timeoutMs, int idleMs, boolean fresh,
            boolean pending, int uploadFd, int responseFd, Call call, long[] timing);

    /**
     * A body is single-use. Supply null and -1 for no body, or a stream and its
     * exact byte count or UNKNOWN_LENGTH. Call owns the stream. Blocking reads must respond to
     * close or interruption so cancellation can stop the producer promptly.
     */
    public static final class Request {
        public static final long UNKNOWN_LENGTH = -2;
        private final String host, scope, method, path;
        private final int port, capabilities, timeoutMs, idleMs;
        // Dial the next hop, never origin addresses through a proxy.
        private final byte[][] addresses;
        private final byte[] echConfig;
        private final String[] headers;
        private final InputStream body;
        private final long length;
        private final boolean fresh;

        public Request(String host, int port, List<byte[]> addresses, byte[] echConfig,
                String scope, int capabilities, String method, String path, String[] headers,
                InputStream body, long length, int timeoutMs, boolean fresh) {
            this(host, port, addresses, echConfig, scope, capabilities, method, path, headers,
                    body, length, timeoutMs, timeoutMs, fresh);
        }

        /** Admission and dialing consume timeoutMs. Payload progress uses the full idle interval. */
        public Request(String host, int port, List<byte[]> addresses, byte[] echConfig,
                String scope, int capabilities, String method, String path, String[] headers,
                InputStream body, long length, int timeoutMs, int idleMs, boolean fresh) {
            if (timeoutMs <= 0 || idleMs <= 0) throw new IllegalArgumentException("timeout");
            if ((headers.length & 1) != 0) throw new IllegalArgumentException("header pairs");
            if (body == null ? length != -1 : length < 0 && length != UNKNOWN_LENGTH)
                throw new IllegalArgumentException("body length");
            this.host = Objects.requireNonNull(host);
            this.port = port;
            this.addresses = new byte[addresses.size()][];
            for (int i = 0; i < this.addresses.length; i++) this.addresses[i] = addresses.get(i).clone();
            this.echConfig = echConfig == null ? null : echConfig.clone();
            this.scope = Objects.requireNonNull(scope);
            this.capabilities = capabilities;
            this.method = Objects.requireNonNull(method);
            this.path = Objects.requireNonNull(path);
            this.headers = headers.clone();
            for (String field : this.headers) Objects.requireNonNull(field);
            this.body = body;
            this.length = length;
            this.timeoutMs = timeoutMs;
            this.idleMs = idleMs;
            this.fresh = fresh;
        }
    }

    public static final class Failure extends IOException {
        private static final long serialVersionUID = 1L;
        public final String code;
        public final boolean mayHaveSent;

        private Failure(String code, boolean mayHaveSent, Throwable cause) {
            super(code, cause);
            this.code = code;
            this.mayHaveSent = mayHaveSent;
        }
    }

    public static final class Response implements AutoCloseable {
        public final int status;
        /** Alternating names and values in wire order, preserving repeated fields. */
        public final String[] headers;
        public final String protocol, ech;
        public final boolean reused;
        /** Only for the first response on a new direct connection. */
        public final byte[] verifiedPeer;
        public final InputStream body;

        private Response(int status, String[] headers, String protocol, String ech,
                boolean reused, byte[] verifiedPeer, InputStream body) {
            this.status = status;
            this.headers = headers;
            this.protocol = protocol;
            this.ech = ech;
            this.reused = reused;
            this.verifiedPeer = verifiedPeer;
            this.body = body;
        }

        /** First matching field, or null. */
        public String header(String name) {
            for (int i = 0; i < headers.length; i += 2) {
                if (headers[i].equalsIgnoreCase(name)) return headers[i + 1];
            }
            return null;
        }

        @Override public void close() { discard(body); }
    }

    /** Shared by the application's admission queue and the per-engine guard. */
    public static final int MAX_CONCURRENT_CALLS = 8;
    private final long engine;
    // A blocked native exchange must always leave room for its upload producer.
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(
            2 * MAX_CONCURRENT_CALLS, 2 * MAX_CONCURRENT_CALLS, 15, TimeUnit.SECONDS, new LinkedBlockingQueue<>(),
            task -> new Thread(task, "Yuetan exchange"));
    private final Set<Call> active = new HashSet<>();
    private long lastId;
    private boolean closed;

    public Transport() {
        workers.allowCoreThreadTimeOut(true);
        engine = createEngine();
        if (engine == 0) throw new IllegalStateException("engine unavailable");
    }

    /** Only opens connections via this application proxy. Null is never a direct fallback. */
    public Transport(ProxyEndpoint proxy) {
        workers.allowCoreThreadTimeOut(true);
        synchronized (Objects.requireNonNull(proxy)) {
            engine = createProxyEngine(proxy.nativeKind(), proxy.port, proxy.username, proxy.password);
        }
        if (engine == 0) throw new IllegalStateException("proxy engine unavailable");
    }

    public Call newCall(Request request) { return new Call(request, null); }

    /** Advisory only. A nonzero value is not a reservation or permission to skip DNS. */
    public int idleSetupMs(String host, int port, List<byte[]> addresses, byte[] config,
            String scope, int capabilities) {
        return idleSetup(engine, host, port, addresses.toArray(new byte[0][]), config, scope, capabilities);
    }

    /**
     * A successful empty batch means NODATA. Null or failed completion ends
     * the dial's wait without authorizing reuse. An explicit fresh call stays isolated.
     */
    public Call newCall(Request request, CompletionStage<byte[][]> otherFamily) {
        return new Call(request, Objects.requireNonNull(otherFamily));
    }

    @Override public void close() {
        Call[] calls;
        synchronized (active) {
            if (closed) return;
            closed = true;
            calls = active.toArray(new Call[0]);
        }
        // Joining native workers must not hold the call registry lock. If
        // there are calls, only the last owner will take the disposal path.
        if (calls.length == 0) dispose();
        for (Call call : calls) call.cancel();
    }

    private void dispose() {
        workers.shutdown();
        closeEngine(engine);
    }

    private static void discard(Closeable resource) {
        if (resource == null) return;
        try { resource.close(); } catch (IOException | RuntimeException ignored) {}
    }

    /** Frozen at final headers or failure. Negative values mean not observed.
     * TCP metrics are socket-wide, up to the proxy when one is in use. */
    public static final class Timing {
        public enum Phase { QUEUE, CONNECT, PROXY, TLS, SEND, HEADERS }
        public final Phase phase;
        public final long queueMs, connectMs, proxyMs, tlsMs, sendMs, headersMs, dialRounds;
        public final long connectionId, requestIndex, siblings;
        public final long initialRttUs, finalRttUs, retransmits, unacked;

        private Timing(long[] values) {
            phase = Phase.values()[(int) values[0] - 1];
            queueMs = values[1];
            connectMs = values[2];
            proxyMs = values[3];
            tlsMs = values[4];
            sendMs = values[5];
            headersMs = values[6];
            dialRounds = values[7];
            connectionId = values[8];
            requestIndex = values[9];
            siblings = values[10];
            initialRttUs = values[11];
            finalRttUs = values[12];
            retransmits = values[13];
            unacked = values[14];
        }
    }

    public final class Call {
        private final Request request;
        private final CompletionStage<byte[][]> otherFamily;
        private InputStream source;
        private Thread producer;
        private final CountDownLatch ready = new CountDownLatch(1);
        private final CountDownLatch done = new CountDownLatch(1);
        private volatile boolean canceled;
        private long id;
        private boolean executed;
        // Under active, one owner each for JNI, the producer and the handed-out body.
        // Keep the slot until all three release their resources, even after cancellation.
        private int owners;
        private Runnable onReleased;
        private InputStream incoming;
        private Response response;
        private Failure failure;
        private long[] measurements;
        private Timing timing;

        private Call(Request request, CompletionStage<byte[][]> otherFamily) {
            this.request = request;
            this.otherFamily = otherFamily;
            this.source = request.body;
        }

        /** Returns on final headers. Read to EOF to verify message completeness. */
        public Response execute() throws IOException {
            return execute(null);
        }

        /** The admission permit belongs to the entire call, not just the response stream.
         * A single-use call notifies its owner once, including rejection before dispatch.
         * The callback must be quick and non-throwing. */
        public Response execute(Runnable released) throws IOException {
            return execute(released, false);
        }

        /** Available to the executing thread after execute returns or throws. */
        public Timing timing() { return timing; }

        public Response execute(Runnable released, boolean measure) throws IOException {
            String rejection;
            synchronized (active) {
                if (executed) throw new IllegalStateException("already executed");
                executed = true;
                if (canceled) rejection = "CANCELED";
                else if (closed) rejection = "ENGINE_CLOSED";
                else if (active.size() >= MAX_CONCURRENT_CALLS) rejection = "BUSY";
                else {
                    rejection = null;
                    id = ++lastId;
                    active.add(this);
                    owners = 1;
                    onReleased = released;
                    if (measure) measurements = new long[15];
                }
            }
            if (rejection != null) {
                try { closeSource(); }
                finally { if (released != null) released.run(); }
                throw new Failure(rejection, false, null);
            }
            try {
                workers.execute(this::exchange);
            } catch (RuntimeException | Error e) {
                closeSource();
                release();
                if (e instanceof Error) throw (Error) e;
                throw new Failure("IO", false, e);
            }
            await(ready);
            if (measurements != null && measurements[0] != 0) timing = new Timing(measurements);
            if (response == null) throw failure;
            if (canceled) throw new Failure("CANCELED", true, null);
            return response;
        }

        private void await(CountDownLatch signal) throws Failure {
            try {
                signal.await();
            } catch (InterruptedException e) {
                cancel();
                Thread.currentThread().interrupt();
                throw new Failure("INTERRUPTED", true, e);
            }
        }

        public void cancel() {
            Response published;
            synchronized (active) {
                if (canceled || (executed && owners == 0)) return;
                canceled = true;
                if (id != 0 && done.getCount() != 0) stopCall(engine, id);
                published = response;
            }
            if (published != null) published.close();
            closeSource();
        }

        private void closeSource() {
            InputStream stream;
            synchronized (active) {
                stream = source;
                source = null;
                // Synchronize with producer exit before the pool can reuse this thread.
                if (stream != null && producer != null && producer != Thread.currentThread()) {
                    producer.interrupt();
                }
            }
            discard(stream);
        }

        private void release() {
            Runnable notify;
            boolean last;
            synchronized (active) {
                if (--owners != 0) return;
                active.remove(this);
                notify = onReleased;
                onReleased = null;
                last = closed && active.isEmpty();
            }
            try {
                if (notify != null) notify.run();
            } finally {
                if (last) dispose();
            }
        }

        // JNI checks again after registration to cover a racing stopCall.
        private boolean beginExchange() {
            if (canceled) return false;
            if (otherFamily != null) {
                // Registered in native code before subscription, even for a
                // synchronously completed result. Do not capture the Call.
                long handle = engine, exchangeId = id;
                otherFamily.whenComplete((batch, error) ->
                        finishAddresses(handle, exchangeId, error == null ? batch : null));
            }
            return !canceled;
        }

        private void connected(int status, String[] headers, String protocol, String ech, boolean reused, byte[] verifiedPeer) {
            synchronized (active) {
                if (canceled || response != null) return;
                response = new Response(status, headers, protocol, ech, reused, verifiedPeer, new Body());
                owners++;
                ready.countDown();
            }
        }

        private void exchange() {
            Failure error = null;
            try {
                String result = canceled ? "0:CANCELED" : transfer();
                if (result != null) {
                    boolean sent = response != null || !result.startsWith("0:");
                    error = new Failure(result.substring(2), sent, null);
                }
            } catch (IOException | RuntimeException | LinkageError e) {
                error = new Failure("IO", response != null, e);
            } finally {
                closeSource();
                if (response == null) discard(incoming);
                synchronized (active) {
                    if (canceled) {
                        error = new Failure("CANCELED", response != null || error == null || error.mayHaveSent, null);
                    } else if (error == null && response == null) {
                        error = new Failure("NO_HEADERS", true, null);
                    }
                    failure = error;
                    done.countDown();
                    ready.countDown();
                }
                release();
            }
        }

        private String transfer() throws IOException {
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            try (ParcelFileDescriptor writer = pipe[1];
                 ParcelFileDescriptor reader = request.body == null ? null : startUpload()) {
                if (canceled) return "0:CANCELED";
                incoming = new ParcelFileDescriptor.AutoCloseInputStream(pipe[0]);
                int upload = reader == null ? -1 : reader.detachFd();
                int download = -1;
                try {
                    download = writer.detachFd();
                    return runExchange(engine, id, request.host, request.port, request.addresses,
                            request.echConfig, request.scope, request.capabilities, request.method,
                            request.path, request.headers, request.length, request.timeoutMs, request.idleMs,
                            request.fresh, otherFamily != null, upload, download, this, measurements);
                } catch (RuntimeException | UnsatisfiedLinkError e) {
                    // Recover only descriptors known not to have reached JNI.
                    if (download < 0 || e instanceof UnsatisfiedLinkError) {
                        if (upload >= 0) discard(ParcelFileDescriptor.adoptFd(upload));
                        if (download >= 0) discard(ParcelFileDescriptor.adoptFd(download));
                    }
                    throw e;
                }
            } finally {
                if (incoming == null) discard(pipe[0]);
            }
        }

        private ParcelFileDescriptor startUpload() throws IOException {
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            synchronized (active) { owners++; }
            try {
                workers.execute(() -> upload(pipe[1]));
                return pipe[0];
            } catch (RuntimeException | Error e) {
                discard(pipe[0]);
                discard(pipe[1]);
                release();
                throw e;
            }
        }

        private void upload(ParcelFileDescriptor writer) {
            try (ParcelFileDescriptor pfd = writer;
                 OutputStream out = new ParcelFileDescriptor.AutoCloseOutputStream(pfd)) {
                synchronized (active) {
                    if (source == null) return;
                    producer = Thread.currentThread();
                }
                byte[] buffer = new byte[16384];
                long remaining = request.length;
                if (remaining == Request.UNKNOWN_LENGTH) {
                    // Distinguish a clean EOF from a close after a failed producer.
                    // Framing applies only to this local pipe, never to HTTP fields.
                    while (!canceled) {
                        int count = request.body.read(buffer, 2, buffer.length - 2);
                        if (count == 0) throw new IOException("Empty upload read");
                        if (count == -1) {
                            out.write(new byte[2]);
                            break;
                        }
                        buffer[0] = (byte) (count >>> 8);
                        buffer[1] = (byte) count;
                        out.write(buffer, 0, count + 2);
                    }
                    return;
                }
                while (!canceled && remaining > 0) {
                    int count = request.body.read(buffer, 0, (int) Math.min(remaining, buffer.length));
                    if (count <= 0) break;
                    out.write(buffer, 0, count);
                    remaining -= count;
                }
            } catch (IOException | RuntimeException ignored) {
                // Closing the pipe reports a short upload. The peer may also
                // have answered early, in which case its response is valid.
            } finally {
                synchronized (active) {
                    // closeSource took the input and interrupted this producer under
                    // the same lock. That wake-up must not reach the release callback.
                    if (producer != null && source == null) Thread.interrupted();
                    producer = null;
                }
                closeSource();
                release();
            }
        }

        private final class Body extends InputStream {
            private final byte[] single = new byte[1];
            private volatile boolean closed;
            private boolean eof;

            @Override public int read() throws IOException {
                return read(single, 0, 1) == -1 ? -1 : single[0] & 255;
            }

            @Override public int read(byte[] bytes, int offset, int length) throws IOException {
                if (offset < 0 || length < 0 || offset > bytes.length - length) throw new IndexOutOfBoundsException();
                if (length == 0) return 0;
                if (canceled) throw new Failure("CANCELED", true, null);
                if (closed) {
                    if (!eof) throw new Failure("CLOSED", true, null);
                    if (failure != null) throw failure;
                    return -1;
                }
                int count;
                try {
                    count = incoming.read(bytes, offset, length);
                } catch (IOException e) {
                    String code = canceled ? "CANCELED" : "IO";
                    cancel();
                    throw new Failure(code, true, e);
                }
                if (canceled) throw new Failure("CANCELED", true, null);
                if (count >= 0) return count;
                await(done);
                eof = true;
                close();
                if (canceled) throw new Failure("CANCELED", true, null);
                if (failure != null) throw failure;
                return -1;
            }

            @Override public void close() {
                synchronized (active) {
                    if (closed) return;
                    closed = true;
                }
                if (done.getCount() != 0) cancel();
                discard(incoming);
                release();
            }
        }
    }
}
