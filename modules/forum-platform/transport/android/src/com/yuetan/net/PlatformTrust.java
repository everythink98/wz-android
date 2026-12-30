package com.yuetan.net;

import android.net.http.X509TrustManagerExtensions;
import android.os.Build;

import java.io.ByteArrayInputStream;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.Provider;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.List;

import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/** Android's app-specific trust policy. BoringSSL separately verifies the DNS SAN. */
public final class PlatformTrust {
    private PlatformTrust() {}

    private static X509TrustManagerExtensions verifier;
    private static Provider platformProvider;
    private static String platformAlgorithm;

    /**
     * Capture the app's platform policy before a browser-specific provider is installed.
     * Each caller owns a fresh factory, never a shared mutable key store or trust manager.
     */
    public static synchronized TrustManagerFactory newPlatformFactory() throws GeneralSecurityException {
        if (platformProvider == null) {
            TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            platformProvider = factory.getProvider();
            platformAlgorithm = factory.getAlgorithm();
            return factory;
        }
        return TrustManagerFactory.getInstance(platformAlgorithm, platformProvider);
    }

    private static synchronized X509TrustManagerExtensions verifier() throws GeneralSecurityException {
        if (verifier == null) {
            TrustManagerFactory factory = newPlatformFactory();
            factory.init((KeyStore) null);
            for (TrustManager manager : factory.getTrustManagers()) {
                if (manager instanceof X509TrustManager) {
                    verifier = new X509TrustManagerExtensions((X509TrustManager) manager);
                    break;
                }
            }
            if (verifier == null) throw new GeneralSecurityException("No platform trust manager");
        }
        return verifier;
    }

    // Called by core/tls.cpp on the handshake thread. No caller-supplied trust anchors.
    static boolean verify(byte[][] encoded, String authType, String host, byte[] ocsp, byte[] sct)
            throws GeneralSecurityException {
        if (encoded.length == 0 || host.isEmpty() || authType.isEmpty()) return false;
        X509TrustManagerExtensions trust = verifier();
        CertificateFactory factory = CertificateFactory.getInstance("X.509");
        X509Certificate[] chain = new X509Certificate[encoded.length];
        try {
            for (int i = 0; i < encoded.length; i++) {
                ByteArrayInputStream in = new ByteArrayInputStream(encoded[i]);
                chain[i] = (X509Certificate) factory.generateCertificate(in);
                if (in.available() != 0) return false;
            }
            chain[0].checkValidity();
            List<X509Certificate> trusted = Build.VERSION.SDK_INT >= 36 && (ocsp != null || sct != null)
                    ? trust.checkServerTrusted(chain, ocsp, sct, authType, host)
                    : trust.checkServerTrusted(chain, authType, host);
            return !trusted.isEmpty() && chain[0].equals(trusted.get(0));
        } catch (CertificateException invalid) {
            return false;
        }
    }
}
