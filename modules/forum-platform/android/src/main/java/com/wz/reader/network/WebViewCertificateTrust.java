package com.wz.reader;

import android.net.http.X509TrustManagerExtensions;
import android.os.Build;
import androidx.annotation.Keep;
import com.yuetan.net.PlatformTrust;
import java.math.BigInteger;
import java.net.Socket;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.Provider;
import java.security.Security;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import javax.net.ssl.ManagerFactoryParameters;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.TrustManagerFactorySpi;
import javax.net.ssl.X509ExtendedTrustManager;
import javax.net.ssl.X509TrustManager;

/** App-private trust for the hostname-aware verifier used by WebView. Native sockets stay on platform trust. */
public final class WebViewCertificateTrust {
  private static final String ALGORITHM = "WzWebViewGateway";
  private static boolean installed;
  private static final AtomicReference<Lease> active = new AtomicReference<>();

  private WebViewCertificateTrust() {}

  /** Must run before creating any WebView. No identity is generated or activated here. */
  public static synchronized void install() throws GeneralSecurityException {
    if (installed) {
      if (!ALGORITHM.equals(TrustManagerFactory.getDefaultAlgorithm())) {
        throw new GeneralSecurityException("Application trust provider was replaced");
      }
      return;
    }
    // The browser and origin handshakes can start in either order.
    PlatformTrust.newPlatformFactory();
    Provider provider = new Provider(ALGORITHM, 1.0, "WZ WebView local gateway certificates") {};
    provider.put("TrustManagerFactory." + ALGORITHM, Factory.class.getName());
    if (Security.addProvider(provider) < 0) throw new GeneralSecurityException("Application trust provider already exists");
    try {
      TrustManagerFactory probe = TrustManagerFactory.getInstance(ALGORITHM, provider);
      probe.init((KeyStore) null);
      if (!(probe.getTrustManagers()[0] instanceof BrowserTrust)) throw new GeneralSecurityException("No hostname verifier");
      Security.setProperty("ssl.TrustManagerFactory.algorithm", ALGORITHM);
      installed = true;
    } catch (GeneralSecurityException | RuntimeException failure) {
      Security.removeProvider(ALGORITHM);
      throw failure;
    }
  }

  /** The caller must also retire all accepted sockets when this owner is cancelled. */
  public static Lease open(GatewayCertificateIdentity identity, BooleanSupplier current) throws Exception {
    return open(identity, current, 443);
  }

  public static Lease open(GatewayCertificateIdentity identity, BooleanSupplier current, int port) throws Exception {
    install();
    Lease lease = new Lease(identity, current, port);
    if (!current.getAsBoolean()) throw new CertificateException("Local gateway certificate owner expired");
    Lease previous = active.getAndSet(lease);
    if (previous != null) previous.close();
    return lease;
  }

  /** Explicit platform trust for the remote website; never contains the local signing CA. */
  public static synchronized X509TrustManager platformTrustManager() throws GeneralSecurityException {
    TrustManagerFactory factory = PlatformTrust.newPlatformFactory();
    factory.init((KeyStore) null);
    return (X509TrustManager) factory.getTrustManagers()[0];
  }

  private static X509TrustManager privateTrust(GatewayCertificateIdentity identity) throws Exception {
    KeyStore roots = KeyStore.getInstance(KeyStore.getDefaultType());
    roots.load(null);
    roots.setCertificateEntry("installation", identity.root);
    TrustManagerFactory factory = PlatformTrust.newPlatformFactory();
    factory.init(roots);
    return (X509TrustManager) factory.getTrustManagers()[0];
  }

  /** Answer only the mutual TLS challenge for a locally verified endpoint. No SSL error callback. */
  public static boolean handleClientCertificate(android.webkit.ClientCertRequest request) {
    Lease lease = active.get();
    if (lease == null || !lease.isCurrent()) return false;
    try {
      GatewayCertificateIdentity.ClientIdentity client = lease.clientIdentity(request.getPrincipals());
      if (client == null || !lease.verifiedHost(GatewayCertificateIdentity.hostname(request.getHost())) ||
          request.getPort() != lease.port || !lease.isCurrent()) return false;
      request.proceed(client.privateKey, client.chain.clone());
      return true;
    } catch (CertificateException | IllegalArgumentException error) {
      return false;
    }
  }

  public static final class Lease implements java.io.Closeable {
    private final GatewayCertificateIdentity identity;
    private final BooleanSupplier current;
    private final X509TrustManager verifier;
    private final GatewayCertificateIdentity.ClientIdentity client;
    private final int port;
    private static final int LIMIT = 64;
    // Guard all three maps with this lease. Other connections may fill both
    // histories while a browser is still validating its own server certificate.
    private final Map<String, X509Certificate> verified = history();
    private final Map<BigInteger, X509Certificate> issued = history();
    // Each active handshake owns its exact leaf. Only verify() can add a hostname.
    private final Map<X509Certificate, String> handshakes = new HashMap<>();
    private volatile boolean closed;

    private static <K> Map<K, X509Certificate> history() {
      return new LinkedHashMap<K, X509Certificate>(32, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<K, X509Certificate> entry) {
          return size() > LIMIT;
        }
      };
    }

    private Lease(GatewayCertificateIdentity identity, BooleanSupplier current, int port) throws Exception {
      this.identity = identity;
      this.current = current;
      this.port = port;
      client = identity.clientIdentity();
      verifier = privateTrust(identity);
    }

    boolean isCurrent() { return !closed && active.get() == this && current.getAsBoolean(); }
    private void checkCurrent() throws CertificateException {
      if (!isCurrent()) throw new CertificateException("Local gateway certificate owner expired");
    }

    private synchronized boolean verifiedHost(String host) {
      return verified.containsKey(host) || handshakes.containsValue(host);
    }

    private synchronized void checkIssued(X509Certificate leaf) throws CertificateException {
      checkCurrent();
      if (!leaf.equals(issued.get(leaf.getSerialNumber())) && !handshakes.containsKey(leaf)) {
        throw new CertificateException("Certificate belongs to an expired gateway lease");
      }
    }

    private X509Certificate issue(String host, boolean accepting) throws Exception {
      checkCurrent();
      X509Certificate leaf = identity.serverCertificate(host, System.currentTimeMillis());
      synchronized (this) {
        checkCurrent();
        if (accepting) {
          if (handshakes.size() >= LIMIT) throw new CertificateException("Too many local handshakes");
          handshakes.put(leaf, null);
        }
        issued.put(leaf.getSerialNumber(), leaf);
      }
      return leaf;
    }

    public SSLContext serverContext(String host) throws Exception {
      return serverContext(host, issue(host, false));
    }

    private SSLContext serverContext(String host, X509Certificate leaf) throws Exception {
      X509ExtendedTrustManager clientTrust = new X509ExtendedTrustManager() {
        private void check(X509Certificate[] chain, String auth) throws CertificateException {
          checkCurrent();
          if (chain.length == 0 || !identity.ownsClient(chain[0])) throw new CertificateException("Unknown local gateway client");
          identity.root.checkValidity();
          for (X509Certificate certificate : chain) certificate.checkValidity();
          verifier.checkClientTrusted(chain, auth);
          checkCurrent();
        }
        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[] { identity.root }; }
        @Override public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException { check(chain, auth); }
        @Override public void checkClientTrusted(X509Certificate[] chain, String auth, Socket socket) throws CertificateException { check(chain, auth); }
        @Override public void checkClientTrusted(X509Certificate[] chain, String auth, SSLEngine engine) throws CertificateException { check(chain, auth); }
        @Override public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException { throw new CertificateException("Client identity is not an upstream trust store"); }
        @Override public void checkServerTrusted(X509Certificate[] chain, String auth, Socket socket) throws CertificateException { checkServerTrusted(chain, auth); }
        @Override public void checkServerTrusted(X509Certificate[] chain, String auth, SSLEngine engine) throws CertificateException { checkServerTrusted(chain, auth); }
      };
      SSLContext context = SSLContext.getInstance("TLS");
      context.init(new javax.net.ssl.KeyManager[] { identity.serverKeys(GatewayCertificateIdentity.hostname(host), leaf, this::isCurrent) },
          new TrustManager[] { clientTrust }, null);
      return context;
    }

    /** Authenticate the app before exposing an accepted CONNECT stream to HTTP. */
    public javax.net.ssl.SSLSocket accept(Socket socket, String host, int timeoutMs) throws Exception {
      return accept(socket, host, timeoutMs, tls -> {});
    }

    public javax.net.ssl.SSLSocket accept(Socket socket, String host, int timeoutMs,
        java.util.function.Consumer<javax.net.ssl.SSLSocket> configure) throws Exception {
      checkCurrent();
      if (!socket.getInetAddress().isLoopbackAddress() || !socket.getLocalAddress().isLoopbackAddress()) {
        throw new CertificateException("Only loopback connections are accepted");
      }
      X509Certificate leaf = issue(host, true);
      try {
        javax.net.ssl.SSLSocket tls = (javax.net.ssl.SSLSocket) serverContext(host, leaf).getSocketFactory()
            .createSocket(socket, "127.0.0.1", socket.getPort(), true);
        try {
          tls.setUseClientMode(false);
          configure.accept(tls);
          tls.setNeedClientAuth(true);
          tls.setEnabledProtocols(new String[] { "TLSv1.3", "TLSv1.2" });
          tls.setSoTimeout(timeoutMs);
          tls.startHandshake();
          checkCurrent();
          return tls;
        } catch (Exception error) { tls.close(); throw error; }
      } finally {
        synchronized (this) { handshakes.remove(leaf); }
      }
    }

    /** Only answer a client-certificate challenge naming this installation's issuer. */
    GatewayCertificateIdentity.ClientIdentity clientIdentity(java.security.Principal[] issuers) throws CertificateException {
      checkCurrent();
      if (issuers == null || issuers.length != 1 || !identity.root.getSubjectX500Principal().equals(issuers[0])) return null;
      return client;
    }

    List<X509Certificate> verify(X509Certificate[] chain, String host) throws CertificateException {
      checkCurrent();
      if (chain.length == 0) {
        throw new CertificateException("Wrong local gateway identity");
      }
      X509Certificate leaf = chain[0];
      checkIssued(leaf);
      List<X509Certificate> result = identity.verifyServer(chain, host, System.currentTimeMillis());
      String name = GatewayCertificateIdentity.hostname(host);
      synchronized (this) {
        // The handshake or its lease may have ended during path validation.
        checkIssued(leaf);
        verified.put(name, leaf);
        handshakes.replace(leaf, name);
      }
      return result;
    }

    @Override public synchronized void close() {
      closed = true;
      active.compareAndSet(this, null);
      issued.clear();
      verified.clear();
      handshakes.clear();
    }
  }

  @Keep
  public static final class Factory extends TrustManagerFactorySpi {
    private TrustManager[] managers;
    @Override protected void engineInit(KeyStore roots) throws java.security.KeyStoreException {
      try {
        TrustManagerFactory factory = PlatformTrust.newPlatformFactory();
        factory.init(roots);
        managers = factory.getTrustManagers();
        // Explicit stores remain entirely under their owner's control.
        if (roots == null) for (int i = 0; i < managers.length; i++) {
          if (managers[i] instanceof X509ExtendedTrustManager) managers[i] = new BrowserTrust((X509ExtendedTrustManager) managers[i]);
        }
      } catch (GeneralSecurityException error) { throw new java.security.KeyStoreException(error); }
    }
    @Override protected void engineInit(ManagerFactoryParameters parameters) throws java.security.InvalidAlgorithmParameterException {
      throw new java.security.InvalidAlgorithmParameterException("Expected a certificate store");
    }
    @Override protected TrustManager[] engineGetTrustManagers() {
      if (managers == null) throw new IllegalStateException("Trust manager factory is not initialized");
      return managers.clone();
    }
  }

  @Keep
  public static final class BrowserTrust extends X509ExtendedTrustManager {
    private final X509ExtendedTrustManager platform;
    private final X509TrustManagerExtensions extension;
    BrowserTrust(X509ExtendedTrustManager platform) { this.platform = platform; extension = new X509TrustManagerExtensions(platform); }
    @Override public X509Certificate[] getAcceptedIssuers() { return platform.getAcceptedIssuers(); }
    @Override public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException { platform.checkClientTrusted(chain, auth); }
    @Override public void checkClientTrusted(X509Certificate[] chain, String auth, Socket socket) throws CertificateException { platform.checkClientTrusted(chain, auth, socket); }
    @Override public void checkClientTrusted(X509Certificate[] chain, String auth, SSLEngine engine) throws CertificateException { platform.checkClientTrusted(chain, auth, engine); }
    // Native TLS sockets and engines always keep platform trust, including new default clients.
    @Override public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException { platform.checkServerTrusted(chain, auth); }
    @Override public void checkServerTrusted(X509Certificate[] chain, String auth, Socket socket) throws CertificateException { platform.checkServerTrusted(chain, auth, socket); }
    @Override public void checkServerTrusted(X509Certificate[] chain, String auth, SSLEngine engine) throws CertificateException { platform.checkServerTrusted(chain, auth, engine); }

    public List<X509Certificate> checkServerTrusted(X509Certificate[] chain, String auth, String host) throws CertificateException {
      Lease lease = active.get();
      if (lease != null && chain.length > 0 && lease.identity.ownsServer(chain[0])) return lease.verify(chain, host);
      return extension.checkServerTrusted(chain, auth, host);
    }

    public List<X509Certificate> checkServerTrusted(X509Certificate[] chain, byte[] ocsp, byte[] sct, String auth, String host)
        throws CertificateException {
      Lease lease = active.get();
      if (lease != null && chain.length > 0 && lease.identity.ownsServer(chain[0])) return lease.verify(chain, host);
      if (Build.VERSION.SDK_INT >= 36) return extension.checkServerTrusted(chain, ocsp, sct, auth, host);
      return extension.checkServerTrusted(chain, auth, host);
    }

    public boolean isSameTrustConfiguration(String left, String right) {
      return (active.get() == null || java.util.Objects.equals(left, right)) && extension.isSameTrustConfiguration(left, right);
    }
    public boolean isUserAddedCertificate(X509Certificate certificate) {
      return extension.isUserAddedCertificate(certificate);
    }
  }
}
