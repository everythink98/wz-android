package com.wz.reader;

import static org.junit.Assert.*;
import android.webkit.ClientCertRequest;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.Security;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509ExtendedTrustManager;
import javax.net.ssl.X509KeyManager;
import javax.net.ssl.X509TrustManager;
import org.bouncycastle.asn1.x500.X500Name;
import org.junit.AfterClass;
import org.junit.BeforeClass;
import org.junit.Test;

public class GatewayCertificateTest {
  private static String originalAlgorithm;
  private static final String HOST = "new-forum.example";

  @BeforeClass public static void install() throws Exception {
    originalAlgorithm = TrustManagerFactory.getDefaultAlgorithm();
    WebViewCertificateTrust.install();
  }
  @AfterClass public static void restore() {
    Security.setProperty("ssl.TrustManagerFactory.algorithm", originalAlgorithm);
    Security.removeProvider("WzWebViewGateway");
  }
  private static KeyPair key() throws Exception {
    KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
    generator.initialize(256);
    return generator.generateKeyPair();
  }
  static GatewayCertificateIdentity identity() throws Exception {
    KeyPair ca = key();
    X500Name name = new X500Name("CN=Per-test private issuer " + java.util.UUID.randomUUID());
    long now = System.currentTimeMillis();
    X509Certificate root = GatewayCertificateIdentity.issue(ca.getPrivate(), name, ca.getPublic(), name,
        now - 60_000L, now + 86_400_000L, null, true, false);
    return new GatewayCertificateIdentity(root, ca.getPrivate(), key(), key());
  }
  private static WebViewCertificateTrust.BrowserTrust browserTrust() throws Exception {
    TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    factory.init((KeyStore) null);
    return (WebViewCertificateTrust.BrowserTrust) factory.getTrustManagers()[0];
  }

  private static X509Certificate[] handshake(WebViewCertificateTrust.Lease lease, boolean browser) throws Exception {
    return handshake(lease, browser, HOST);
  }
  private static X509Certificate[] handshake(WebViewCertificateTrust.Lease lease, boolean browser, String sni) throws Exception {
    return handshake(lease, browser, sni, HOST);
  }
  private static X509Certificate[] handshake(WebViewCertificateTrust.Lease lease, boolean browser, String sni,
      String host) throws Exception {
    SSLContext serverContext = lease.serverContext(host);
    try (SSLServerSocket server = (SSLServerSocket) serverContext.getServerSocketFactory()
        .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
      server.setSoTimeout(5000);
      var executor = Executors.newSingleThreadExecutor();
      try {
        var serving = executor.submit(() -> {
          try (SSLSocket socket = (SSLSocket) server.accept()) {
            socket.setSoTimeout(5000);
            socket.startHandshake();
          } catch (Exception ignored) {}
        });
        SSLContext client = SSLContext.getInstance("TLS");
        WebViewCertificateTrust.BrowserTrust trust = browserTrust();
        X509ExtendedTrustManager verifier = new X509ExtendedTrustManager() {
          @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
          @Override public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException { throw new CertificateException("Not a server"); }
          @Override public void checkClientTrusted(X509Certificate[] chain, String auth, Socket socket) throws CertificateException { checkClientTrusted(chain, auth); }
          @Override public void checkClientTrusted(X509Certificate[] chain, String auth, SSLEngine engine) throws CertificateException { checkClientTrusted(chain, auth); }
          @Override public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException { trust.checkServerTrusted(chain, auth, host); }
          @Override public void checkServerTrusted(X509Certificate[] chain, String auth, Socket socket) throws CertificateException { checkServerTrusted(chain, auth); }
          @Override public void checkServerTrusted(X509Certificate[] chain, String auth, SSLEngine engine) throws CertificateException { checkServerTrusted(chain, auth); }
        };
        client.init(null, browser ? new TrustManager[] { verifier } : null, null);
        X509Certificate[] result;
        try (SSLSocket socket = (SSLSocket) client.getSocketFactory().createSocket("127.0.0.1", server.getLocalPort())) {
          var parameters = socket.getSSLParameters();
          if (sni != null) parameters.setServerNames(java.util.List.of(new javax.net.ssl.SNIHostName(sni)));
          socket.setSSLParameters(parameters);
          socket.setSoTimeout(5000);
          socket.startHandshake();
          result = Arrays.copyOf(socket.getSession().getPeerCertificates(), 2, X509Certificate[].class);
        }
        serving.get(5, TimeUnit.SECONDS);
        return result;
      } finally { executor.shutdownNow(); }
    }
  }

  // Pause one real mutual handshake while other local connections fill the recent history.
  private static final class DelayedBrowser extends ClientCertRequest implements X509TrustManager, X509KeyManager {
    private final WebViewCertificateTrust.Lease lease;
    private final boolean delayClientCallback;
    private Principal[] issuers;
    private PrivateKey key;
    private X509Certificate[] chain;

    DelayedBrowser(WebViewCertificateTrust.Lease lease, boolean delayClientCallback) {
      this.lease = lease;
      this.delayClientCallback = delayClientCallback;
    }
    @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
    @Override public void checkClientTrusted(X509Certificate[] c, String auth) throws CertificateException {
      throw new CertificateException("Not a server");
    }
    @Override public void checkServerTrusted(X509Certificate[] c, String auth) throws CertificateException {
      try {
        var trust = browserTrust();
        if (delayClientCallback) trust.checkServerTrusted(c, auth, HOST);
        for (int i = 0; i < 65; i++) {
          String name = "page-" + i + ".example";
          if (delayClientCallback) handshake(lease, true, name, name);
          else lease.serverContext(name);
        }
        if (!delayClientCallback) trust.checkServerTrusted(c, auth, HOST);
      } catch (Exception error) { throw new CertificateException("Overlapping browser handshakes", error); }
    }
    @Override public String chooseClientAlias(String[] types, Principal[] authorities, Socket socket) {
      issuers = authorities;
      assertTrue("The active browser lost its verified host", WebViewCertificateTrust.handleClientCertificate(this));
      return "local";
    }
    @Override public Principal[] getPrincipals() { return issuers; }
    @Override public String getHost() { return HOST; }
    @Override public int getPort() { return 443; }
    @Override public String[] getKeyTypes() { return new String[] { "EC" }; }
    @Override public void proceed(PrivateKey value, X509Certificate[] certificates) { key = value; chain = certificates; }
    @Override public void cancel() { fail("Unexpected cancellation"); }
    @Override public void ignore() { fail("Unexpected ignored request"); }
    @Override public X509Certificate[] getCertificateChain(String alias) { return chain; }
    @Override public PrivateKey getPrivateKey(String alias) { return key; }
    @Override public String[] getClientAliases(String type, Principal[] authorities) { return null; }
    @Override public String[] getServerAliases(String type, Principal[] authorities) { return null; }
    @Override public String chooseServerAlias(String type, Principal[] authorities, Socket socket) { return null; }
  }

  private static void delayedHandshake(boolean delayClientCallback) throws Exception {
    var executor = Executors.newSingleThreadExecutor();
    try (var lease = WebViewCertificateTrust.open(identity(), () -> true);
         var listener = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
         Socket local = new Socket(listener.getInetAddress(), listener.getLocalPort());
         Socket incoming = listener.accept()) {
      var browser = new DelayedBrowser(lease, delayClientCallback);
      SSLContext context = SSLContext.getInstance("TLS");
      context.init(new X509KeyManager[] { browser }, new TrustManager[] { browser }, null);
      var accepted = executor.submit(() -> lease.accept(incoming, HOST, 20_000));
      try (SSLSocket tls = (SSLSocket) context.getSocketFactory().createSocket(local, HOST, 443, true)) {
        // Complete the server certificate check before the client certificate callback.
        tls.setEnabledProtocols(new String[] { "TLSv1.2" });
        tls.setSoTimeout(20_000);
        tls.startHandshake();
        try (SSLSocket peer = accepted.get(5, TimeUnit.SECONDS)) {
          assertEquals(browser.chain[0], peer.getSession().getPeerCertificates()[0]);
        }
        if (delayClientCallback) assertFalse(WebViewCertificateTrust.handleClientCertificate(browser));
        else {
          X509Certificate[] sent = Arrays.copyOf(tls.getSession().getPeerCertificates(), 2, X509Certificate[].class);
          assertThrows(CertificateException.class, () -> browserTrust().checkServerTrusted(sent, "EC", HOST));
        }
      }
    } finally { executor.shutdownNow(); }
  }

  @Test public void issuingLaterLeavesCannotInterruptAnEarlierServerCheck() throws Exception {
    delayedHandshake(false);
  }

  @Test public void otherVerifiedPagesCannotInterruptAnEarlierClientCallback() throws Exception {
    delayedHandshake(true);
  }

  @Test public void cancelledHandshakesReleaseTheirReservations() throws Exception {
    try (var lease = WebViewCertificateTrust.open(identity(), () -> true);
         var listener = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
      var cancelled = new IllegalStateException("Client closed before handshake");
      for (int i = 0; i < 65; i++) {
        try (Socket local = new Socket(listener.getInetAddress(), listener.getLocalPort());
             Socket incoming = listener.accept()) {
          assertSame(cancelled, assertThrows(IllegalStateException.class,
              () -> lease.accept(incoming, HOST, 5000, tls -> { throw cancelled; })));
        }
      }
    }
  }

  @Test public void signsOneExactHostWithShortServerOnlyPurpose() throws Exception {
    GatewayCertificateIdentity identity = identity();
    long now = System.currentTimeMillis();
    X509Certificate leaf = identity.serverCertificate(HOST, now);
    assertEquals(0, identity.certificate().getBasicConstraints());
    assertEquals(-1, leaf.getBasicConstraints());
    assertEquals(Arrays.asList("1.3.6.1.5.5.7.3.1"), leaf.getExtendedKeyUsage());
    assertTrue(leaf.getNotAfter().getTime() - now <= 7_200_000L);
    assertEquals(Arrays.asList(leaf, identity.certificate()), identity.verifyServer(new X509Certificate[] { leaf }, HOST, now));
    assertNotEquals(leaf.getSerialNumber(), identity.serverCertificate(HOST, now).getSerialNumber());
  }

  @Test public void rejectsWrongHostnameExpiredLeafAndDifferentInstallation() throws Exception {
    GatewayCertificateIdentity identity = identity();
    long now = System.currentTimeMillis();
    X509Certificate leaf = identity.serverCertificate(HOST, now);
    X509Certificate[] chain = { leaf, identity.certificate() };
    assertThrows(CertificateException.class, () -> identity.verifyServer(chain, "sibling.example", now));
    assertThrows(CertificateException.class, () -> identity.verifyServer(chain, HOST, now + 7_300_000L));
    assertThrows(CertificateException.class, () -> identity().verifyServer(chain, HOST, now));
  }

  @Test public void rejectsForgedSignatureEvenWithTheCorrectEndpointKeyAndName() throws Exception {
    GatewayCertificateIdentity identity = identity();
    long now = System.currentTimeMillis();
    X509Certificate genuine = identity.serverCertificate(HOST, now);
    X509Certificate forged = GatewayCertificateIdentity.issue(key().getPrivate(),
        new X500Name(identity.certificate().getSubjectX500Principal().getName()), genuine.getPublicKey(),
        new X500Name("CN=Forged local endpoint"), now - 1000L, now + 60_000L, HOST, false, false);
    assertThrows(CertificateException.class, () -> identity.verifyServer(new X509Certificate[] { forged }, HOST, now));
  }

  @Test public void doesNotTurnClientCredentialsOrTheRootIntoServerIdentities() throws Exception {
    GatewayCertificateIdentity identity = identity();
    GatewayCertificateIdentity.ClientIdentity client = identity.clientIdentity();
    assertEquals(Arrays.asList("1.3.6.1.5.5.7.3.2"), client.chain[0].getExtendedKeyUsage());
    assertThrows(CertificateException.class, () -> identity.verifyServer(client.chain, HOST, System.currentTimeMillis()));
    assertThrows(CertificateException.class, () -> identity.verifyServer(new X509Certificate[] { identity.certificate() }, HOST, System.currentTimeMillis()));
  }

  @Test public void canonicalizesDnsNamesAndRejectsAuthoritySyntax() {
    assertEquals("new-forum.example", GatewayCertificateIdentity.hostname("NEW-FORUM.EXAMPLE."));
    assertEquals(java.net.IDN.toASCII("论坛.example"), GatewayCertificateIdentity.hostname("论坛.example"));
    for (String host : new String[] { "", " ", "*.example", "https://example.com", "a@b.com", "host:443", "127.0.0.1", "::1", "a..example", "-a.example", "a-.example" }) {
      assertThrows(host, IllegalArgumentException.class, () -> GatewayCertificateIdentity.hostname(host));
    }
  }

  @Test public void browserVerificationAcceptsOnlyAnIssuedCurrentLeaseCertificate() throws Exception {
    GatewayCertificateIdentity identity = identity();
    try (WebViewCertificateTrust.Lease lease = WebViewCertificateTrust.open(identity, () -> true)) {
      X509Certificate[] chain = handshake(lease, true);
      assertEquals(2, browserTrust().checkServerTrusted(chain, "EC", HOST).size());
      X509Certificate unregistered = identity.serverCertificate(HOST, System.currentTimeMillis());
      assertThrows(CertificateException.class, () -> browserTrust().checkServerTrusted(new X509Certificate[] { unregistered }, "EC", HOST));
    }
  }

  @Test public void aFreshDefaultNativeTlsClientStillRejectsTheLocalIssuer() throws Exception {
    try (WebViewCertificateTrust.Lease lease = WebViewCertificateTrust.open(identity(), () -> true)) {
      assertThrows(SSLHandshakeException.class, () -> handshake(lease, false));
    }
  }

  @Test public void refusesMissingOrMismatchedBrowserSniBeforeSendingHttp() throws Exception {
    try (WebViewCertificateTrust.Lease lease = WebViewCertificateTrust.open(identity(), () -> true)) {
      assertThrows(SSLHandshakeException.class, () -> handshake(lease, true, "other.example"));
      assertThrows(SSLHandshakeException.class, () -> handshake(lease, true, null));
    }
  }

  @Test public void explicitUpstreamTrustNeverAcceptsTheGatewayCertificate() throws Exception {
    GatewayCertificateIdentity identity = identity();
    X509Certificate leaf = identity.serverCertificate(HOST, System.currentTimeMillis());
    assertThrows(CertificateException.class, () -> WebViewCertificateTrust.platformTrustManager()
        .checkServerTrusted(new X509Certificate[] { leaf, identity.certificate() }, "EC"));
  }

  @Test public void retiringTheRouteRejectsPreviouslyIssuedCertificates() throws Exception {
    AtomicBoolean current = new AtomicBoolean(true);
    try (WebViewCertificateTrust.Lease lease = WebViewCertificateTrust.open(identity(), current::get)) {
      X509Certificate[] chain = handshake(lease, true);
      current.set(false);
      assertThrows(CertificateException.class, () -> browserTrust().checkServerTrusted(chain, "EC", HOST));
      assertThrows(CertificateException.class, () -> lease.serverContext(HOST));
    }
  }

  @Test public void replacingTheLeaseInvalidatesOldCertificatesAndOldCloseCannotClearNewTrust() throws Exception {
    GatewayCertificateIdentity identity = identity();
    WebViewCertificateTrust.Lease old = WebViewCertificateTrust.open(identity, () -> true);
    X509Certificate[] oldChain = handshake(old, true);
    try (WebViewCertificateTrust.Lease next = WebViewCertificateTrust.open(identity, () -> true)) {
      old.close();
      X509Certificate[] nextChain = handshake(next, true);
      assertThrows(CertificateException.class, () -> browserTrust().checkServerTrusted(oldChain, "EC", HOST));
      assertEquals(2, browserTrust().checkServerTrusted(nextChain, "EC", HOST).size());
    }
  }

  @Test public void neverAnswersAnUnrelatedClientCertificateIssuer() throws Exception {
    GatewayCertificateIdentity identity = identity();
    try (WebViewCertificateTrust.Lease lease = WebViewCertificateTrust.open(identity, () -> true)) {
      assertNull(lease.clientIdentity(null));
      assertNull(lease.clientIdentity(new java.security.Principal[] { identity().certificate().getSubjectX500Principal() }));
      assertNotNull(lease.clientIdentity(new java.security.Principal[] { identity.certificate().getSubjectX500Principal() }));
    }
  }
}
