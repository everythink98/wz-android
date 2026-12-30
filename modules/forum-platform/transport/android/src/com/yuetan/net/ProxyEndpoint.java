package com.yuetan.net;

import java.util.Arrays;
import java.util.Objects;

/**
 * Fixed proxy policy. Each request supplies the current addresses of this proxy.
 * The application owns the input arrays. Close this copy as soon as the engine opens.
 */
public final class ProxyEndpoint implements AutoCloseable {
    public enum Kind { HTTP, SOCKS5 }
    public final Kind kind;
    public final int port;
    final byte[] username, password;
    private boolean closed;

    public ProxyEndpoint(Kind kind, int port, byte[] username, byte[] password) {
        this.kind = Objects.requireNonNull(kind);
        this.port = port;
        if (port < 1 || port > 65535) throw new IllegalArgumentException("proxy port");
        if (!supports(kind, username, password)) throw new IllegalArgumentException("unsupported proxy fields");
        this.username = username.clone();
        this.password = password.clone();
    }

    /** Check representability before a route is published, never after a failed connection. */
    public static boolean supports(Kind kind, byte[] username, byte[] password) {
        boolean socks = Objects.requireNonNull(kind) == Kind.SOCKS5;
        if (socks && (username.length == 0) != (password.length == 0)) return false;
        int limit = socks ? 255 : 1024;
        return valid(username, limit, !socks) && valid(password, limit, false);
    }

    private static boolean valid(byte[] field, int limit, boolean rejectColon) {
        if (field.length > limit) return false;
        for (byte b : field) {
            int value = b & 255;
            if (value < 32 || value == 127 || rejectColon && value == ':') return false;
        }
        return true;
    }

    int nativeKind() {
        if (closed) throw new IllegalStateException("proxy closed");
        return kind == Kind.HTTP ? 1 : 2;
    }

    @Override public synchronized void close() {
        closed = true;
        Arrays.fill(username, (byte)0);
        Arrays.fill(password, (byte)0);
    }
}
