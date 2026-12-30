package com.wz.reader.trustprobe;

import android.app.Activity;
import android.net.http.SslError;
import android.os.Bundle;
import android.util.Log;
import android.webkit.ClientCertRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;
import com.wz.reader.GatewayCertificateIdentity;
import com.wz.reader.WebViewCertificateTrust;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.security.MessageDigest;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;

/** Uses the unchanged product certificate classes. No fixture issuer or remote service. */
public final class MainActivity extends Activity {
  private static final String TAG = "WzCertificateProof";
  private WebViewCertificateTrust.Lease lease;
  private ServerSocket listener;
  private final AtomicBoolean current = new AtomicBoolean(true);
  private TextView status;

  private void report(String value) {
    Log.i(TAG, value);
    runOnUiThread(() -> status.setText(value));
  }

  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    status = new TextView(this);
    LinearLayout layout = new LinearLayout(this);
    layout.setOrientation(LinearLayout.VERTICAL);
    layout.addView(status);
    setContentView(layout);
    try {
      WebViewCertificateTrust.install();
      javax.net.ssl.TrustManagerFactory observed = javax.net.ssl.TrustManagerFactory.getInstance(javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm());
      observed.init((java.security.KeyStore) null);
      report("default-verifier=" + observed.getTrustManagers()[0].getClass().getSimpleName());
      GatewayCertificateIdentity identity = GatewayCertificateIdentity.load(this);
      byte[] fingerprint = MessageDigest.getInstance("SHA-256").digest(identity.certificate().getPublicKey().getEncoded());
      String fingerprintText = android.util.Base64.encodeToString(fingerprint, android.util.Base64.NO_WRAP);
      String previous = getPreferences(0).getString("public-key", null);
      if (previous != null && !previous.equals(fingerprintText)) throw new IllegalStateException("Installation key changed");
      getPreferences(0).edit().putString("public-key", fingerprintText).commit();
      if (!identity.certificate().equals(GatewayCertificateIdentity.load(this).certificate())) throw new IllegalStateException("Identity reload changed");
      report("identity-stable returning=" + (previous != null));
      listener = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
      lease = WebViewCertificateTrust.open(identity, current::get, listener.getLocalPort());
      String selected = getIntent().getStringExtra("case");
      final String scenario = selected == null ? "valid" : selected;
      SSLContext serverContext = lease.serverContext("localhost");
      new Thread(() -> {
        while (!listener.isClosed()) {
          try {
            Socket socket = listener.accept();
            new Thread(() -> {
              final SSLSocket accepted;
              try {
                accepted = lease.accept(socket, "localhost", 5000);
              } catch (Exception rejected) {
                try { socket.close(); } catch (Exception ignored) {}
                if ("foreign".equals(scenario)) {
                  Throwable cause = rejected;
                  while (cause != null && !"Unknown local gateway client".equals(cause.getMessage())) cause = cause.getCause();
                  report(cause == null ? "FAIL other-rejection" : "foreign-certificate-rejected");
                }
                report("handshake-rejected case=" + scenario + " type=" + rejected.getClass().getSimpleName());
                return;
              }
              try (SSLSocket tls = accepted) {
                java.io.BufferedReader input = new java.io.BufferedReader(new java.io.InputStreamReader(
                    tls.getInputStream(), java.nio.charset.StandardCharsets.US_ASCII));
                String request = input.readLine();
                if (request == null || !request.matches("[A-Z]+ \\S+ HTTP/1\\.[01]")) {
                  throw new java.io.IOException("Missing HTTP request");
                }
                String line;
                do {
                  line = input.readLine();
                  if (line == null) throw new java.io.EOFException("Incomplete HTTP headers");
                } while (!line.isEmpty());
                report("mutual-tls-received case=" + scenario);
                byte[] body = "<title>device-certificate-ok</title>Device certificate and mutual TLS accepted".getBytes(java.nio.charset.StandardCharsets.UTF_8);
                tls.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nCache-Control: no-store\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n").getBytes(java.nio.charset.StandardCharsets.US_ASCII));
                tls.getOutputStream().write(body);
                tls.getOutputStream().flush();
              } catch (Exception failure) {
                report("FAIL http case=" + scenario + " type=" + failure.getClass().getSimpleName());
              }
            }, "certificate-proof-connection").start();
          } catch (Exception error) { break; }
        }
      }, "certificate-proof-listener").start();

      if ("foreign".equals(scenario)) {
        android.content.Intent caller = new android.content.Intent()
            .setClassName("com.wz.reader.gatewayprobe.dual", "com.wz.reader.ForeignClientActivity")
            .putExtra("port", listener.getLocalPort())
            .putExtra("issuer", identity.certificate().getEncoded());
        startActivityForResult(caller, 1);
        return;
      }

      // This peer does not request a client certificate, isolating the native server-trust check.
      SSLServerSocket nativePeer = (SSLServerSocket) serverContext.getServerSocketFactory()
          .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
      nativePeer.setNeedClientAuth(false);
      new Thread(() -> {
        try (SSLServerSocket server = nativePeer; SSLSocket socket = (SSLSocket) server.accept()) {
          socket.setSoTimeout(5000);
          socket.startHandshake();
        } catch (Exception ignored) {}
      }, "certificate-proof-native-peer").start();
      new Thread(() -> {
        try {
          SSLContext nativeContext = SSLContext.getInstance("TLS");
          nativeContext.init(null, null, null);
          try (SSLSocket socket = (SSLSocket) nativeContext.getSocketFactory().createSocket("localhost", nativePeer.getLocalPort())) {
            javax.net.ssl.SSLParameters params = socket.getSSLParameters();
            params.setServerNames(java.util.Collections.singletonList(new javax.net.ssl.SNIHostName("localhost")));
            socket.setSSLParameters(params);
            socket.setSoTimeout(5000);
            socket.startHandshake();
            report("FAIL native-trusted-local");
          }
        } catch (SSLHandshakeException expected) {
          Throwable cause = expected;
          while (cause != null && !(cause instanceof java.security.cert.CertificateException)) cause = cause.getCause();
          report(cause != null ? "native-rejected-local" : "FAIL native-other-error");
        }
        catch (Exception failure) { report("FAIL native-check " + failure.getClass().getSimpleName()); }
      }, "certificate-proof-native-client").start();

      WebView browser = new WebView(this);
      layout.addView(browser, new LinearLayout.LayoutParams(-1, 0, 1));
      browser.setWebViewClient(new WebViewClient() {
        @Override public void onReceivedClientCertRequest(WebView view, ClientCertRequest request) {
          boolean handled = !"no-client".equals(scenario) && WebViewCertificateTrust.handleClientCertificate(request);
          if (!handled) request.ignore();
          report("client-challenge matched=" + handled);
        }
        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
          handler.cancel();
          report("ssl-rejected case=" + scenario);
        }
        @Override public void onReceivedError(WebView view, android.webkit.WebResourceRequest request, android.webkit.WebResourceError error) {
          report("web-error case=" + scenario + " code=" + error.getErrorCode());
        }
        @Override public void onPageFinished(WebView view, String url) {
          report("page-finished case=" + scenario + " title=" + view.getTitle());
        }
      });
      if ("revoked".equals(scenario)) { current.set(false); lease.close(); }
      browser.loadUrl("https://" + ("wrong-host".equals(scenario) ? "127.0.0.1" : "localhost") + ":" + listener.getLocalPort() + "/");
    } catch (Exception error) { Log.e(TAG, "FAIL " + error.getClass().getSimpleName()); status.setText("FAIL " + error.getClass().getSimpleName()); }
  }

  @Override protected void onActivityResult(int request, int result, android.content.Intent data) {
    super.onActivityResult(request, result, data);
    if (request == 1) report(result == RESULT_OK ? "foreign-offered" : "FAIL foreign-client");
  }

  @Override public void onDestroy() {
    current.set(false);
    if (lease != null) lease.close();
    if (listener != null) try { listener.close(); } catch (Exception ignored) {}
    super.onDestroy();
  }
}
