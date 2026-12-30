package com.yuetan.net;

import static org.junit.Assert.*;

import android.net.http.X509TrustManagerExtensions;
import com.wz.reader.WebViewCertificateTrust;
import java.security.Security;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.List;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import okhttp3.tls.HeldCertificate;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE, shadows = PlatformTrustTest.ObservedExtensions.class)
public class PlatformTrustTest {
  // Record the policy actually consulted at the Android boundary. Never accept the test issuer.
  @Implements(X509TrustManagerExtensions.class)
  public static class ObservedExtensions {
    private X509TrustManager policy;
    static X509TrustManager observed;
    @Implementation protected void __constructor__(X509TrustManager manager) { policy = manager; }
    @Implementation protected List<X509Certificate> checkServerTrusted(
        X509Certificate[] chain, String auth, String host) throws CertificateException {
      observed = policy;
      throw new CertificateException("untrusted test issuer");
    }
  }

  @Test public void firstUpstreamVerificationAfterBrowserStartupUsesOriginalPlatformPolicy() throws Exception {
    String original = TrustManagerFactory.getDefaultAlgorithm();
    TrustManagerFactory platform = TrustManagerFactory.getInstance(original);
    platform.init((java.security.KeyStore) null);
    X509TrustManager before = (X509TrustManager) platform.getTrustManagers()[0];
    byte[] cert = new HeldCertificate.Builder().commonName("test.example").build().certificate().getEncoded();
    try {
      WebViewCertificateTrust.install();
      assertFalse(PlatformTrust.verify(new byte[][] {cert}, "EC", "test.example", null, null));
      assertNotNull(ObservedExtensions.observed);
      assertEquals(before.getClass(), ObservedExtensions.observed.getClass());
    } finally {
      Security.setProperty("ssl.TrustManagerFactory.algorithm", original);
      Security.removeProvider("WzWebViewGateway");
    }
  }
}
