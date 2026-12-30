package com.wz.reader;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import java.io.ByteArrayInputStream;
import java.net.Socket;
import java.security.KeyStore;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import javax.net.ssl.KeyManager;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509ExtendedKeyManager;

/** Only in the synthetic probe APK. Deliberately present a different installation's own identity. */
public final class ForeignClientActivity extends Activity {
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    if (!"com.wz.reader.trustprobe".equals(getCallingPackage())) {
      finish();
      return;
    }
    new Thread(() -> {
      boolean rejected = false;
      try {
        int port = getIntent().getIntExtra("port", -1);
        X509Certificate server = (X509Certificate) CertificateFactory.getInstance("X.509")
            .generateCertificate(new ByteArrayInputStream(getIntent().getByteArrayExtra("issuer")));
        GatewayCertificateIdentity own = GatewayCertificateIdentity.load(this);
        if (server.equals(own.certificate())) throw new IllegalStateException("Shared installation key");
        KeyStore trust = KeyStore.getInstance(KeyStore.getDefaultType());
        trust.load(null, null);
        trust.setCertificateEntry("test-server", server);
        TrustManagerFactory tm = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tm.init(trust);
        TestKey key = new TestKey(own.clientIdentity());
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(new KeyManager[] { key }, tm.getTrustManagers(), null);
        try (SSLSocket socket = (SSLSocket) context.getSocketFactory().createSocket("localhost", port)) {
          socket.setSoTimeout(5000);
          SSLParameters parameters = socket.getSSLParameters();
          parameters.setEndpointIdentificationAlgorithm("HTTPS");
          socket.setSSLParameters(parameters);
          try {
            socket.startHandshake();
            // TLS 1.3 may only deliver the server's rejection on the first read.
            socket.getOutputStream().write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".getBytes(java.nio.charset.StandardCharsets.US_ASCII));
            rejected = socket.getInputStream().read() == -1 && key.offered;
          } catch (javax.net.ssl.SSLException refused) {
            rejected = key.offered;
          }
        }
      } catch (Exception failure) {
        rejected = false;
      }
      final boolean result = rejected;
      runOnUiThread(() -> {
        setResult(result ? RESULT_OK : RESULT_CANCELED, new Intent());
        finish();
      });
    }, "foreign-client-check").start();
  }

  private static final class TestKey extends X509ExtendedKeyManager {
    private final GatewayCertificateIdentity.ClientIdentity client;
    volatile boolean offered;
    TestKey(GatewayCertificateIdentity.ClientIdentity client) { this.client = client; }
    @Override public String chooseClientAlias(String[] types, Principal[] issuers, Socket socket) { return "fixture"; }
    @Override public X509Certificate[] getCertificateChain(String alias) { return client.chain.clone(); }
    @Override public PrivateKey getPrivateKey(String alias) { offered = true; return client.privateKey; }
    @Override public String[] getClientAliases(String type, Principal[] issuers) { return new String[]{"fixture"}; }
    @Override public String[] getServerAliases(String type, Principal[] issuers) { return null; }
    @Override public String chooseServerAlias(String type, Principal[] issuers, Socket socket) { return null; }
  }
}
