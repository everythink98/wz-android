package com.wz.reader;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.math.BigInteger;
import java.net.IDN;
import java.net.Socket;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.Date;
import java.util.Locale;
import java.util.UUID;
import javax.net.ssl.KeyManager;
import javax.net.ssl.ExtendedSSLSession;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SNIServerName;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.X509ExtendedKeyManager;
import org.bouncycastle.asn1.x500.X500Name;
import org.bouncycastle.asn1.x509.BasicConstraints;
import org.bouncycastle.asn1.x509.ExtendedKeyUsage;
import org.bouncycastle.asn1.x509.Extension;
import org.bouncycastle.asn1.x509.GeneralName;
import org.bouncycastle.asn1.x509.GeneralNames;
import org.bouncycastle.asn1.x509.KeyPurposeId;
import org.bouncycastle.asn1.x509.KeyUsage;
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;

/** App-private signing identity. Nothing is installed in an Android trust store. */
public final class GatewayCertificateIdentity {
  private static final String STORE = "AndroidKeyStore";
  private static final String ROOT = "wz.webview.gateway.root.v1";
  private static final String SERVER = "wz.webview.gateway.tls-server.v1";
  private static final String CLIENT = "wz.webview.gateway.tls-client.v1";
  private static final javax.security.auth.x500.X500Principal BOOTSTRAP =
      new javax.security.auth.x500.X500Principal("CN=WZ gateway root bootstrap");
  private static final long DAY = 86_400_000L;
  private static final SecureRandom RANDOM = new SecureRandom();
  final X509Certificate root;
  private final PrivateKey issuer;
  private final KeyPair server;
  private final KeyPair client;

  GatewayCertificateIdentity(X509Certificate root, PrivateKey issuer, KeyPair server, KeyPair client) {
    this.root = root;
    this.issuer = issuer;
    this.server = server;
    this.client = client;
  }

  /** A damaged/expired existing identity is an error, never an implicit key rotation. */
  public static synchronized GatewayCertificateIdentity load(android.content.Context context) throws Exception {
    java.io.File lock = new java.io.File(context.getNoBackupFilesDir(), "webview-gateway-identity.lock");
    try (java.io.RandomAccessFile file = new java.io.RandomAccessFile(lock, "rw");
         java.nio.channels.FileLock held = file.getChannel().lock()) {
      if (!held.isValid()) throw new GeneralSecurityException("Gateway identity lock unavailable");
      return loadLocked();
    }
  }

  private static GatewayCertificateIdentity loadLocked() throws Exception {
    KeyStore store = KeyStore.getInstance(STORE);
    store.load(null);
    boolean existing = store.containsAlias(ROOT);
    if (!existing && (store.containsAlias(SERVER) || store.containsAlias(CLIENT))) {
      throw new GeneralSecurityException("Incomplete gateway identity");
    }
    if (!existing) generate(ROOT);
    X509Certificate root = (X509Certificate) store.getCertificate(ROOT);
    // Finish an interrupted first creation using the same non-exportable key.
    if (root.getBasicConstraints() == -1 && root.getSubjectX500Principal().equals(BOOTSTRAP)) {
      KeyPair rootKey = pair(store, ROOT);
      long now = System.currentTimeMillis();
      X500Name name = new X500Name("CN=WZ local gateway " + UUID.randomUUID());
      root = issue(rootKey.getPrivate(), name, rootKey.getPublic(), name,
          now - 300_000L, now + 3650L * DAY, null, true, false);
      store.setKeyEntry(ROOT, rootKey.getPrivate(), null, new X509Certificate[] { root });
    }
    root.checkValidity();
    root.verify(root.getPublicKey());
    if (root.getBasicConstraints() != 0 || root.getKeyUsage() == null || !root.getKeyUsage()[5]) {
      throw new GeneralSecurityException("Invalid gateway signing identity");
    }
    // Completing a missing endpoint key does not replace the signing identity.
    if (!store.containsAlias(SERVER)) generate(SERVER);
    if (!store.containsAlias(CLIENT)) generate(CLIENT);
    PrivateKey issuer = (PrivateKey) store.getKey(ROOT, null);
    KeyPair server = pair(store, SERVER);
    KeyPair client = pair(store, CLIENT);
    if (issuer.getEncoded() != null || server.getPrivate().getEncoded() != null || client.getPrivate().getEncoded() != null) {
      throw new GeneralSecurityException("Gateway keys must be non-exportable");
    }
    return new GatewayCertificateIdentity(root, issuer, server, client);
  }

  private static KeyPair pair(KeyStore store, String alias) throws Exception {
    return new KeyPair(store.getCertificate(alias).getPublicKey(), (PrivateKey) store.getKey(alias, null));
  }

  private static KeyPair generate(String alias) throws GeneralSecurityException {
    KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE);
    KeyGenParameterSpec.Builder specification = new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
        .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"));
    if (ROOT.equals(alias)) specification.setCertificateSubject(BOOTSTRAP).setDigests(KeyProperties.DIGEST_SHA256);
    // Conscrypt hashes TLS signature inputs itself and asks Keystore for NONEwithECDSA.
    else specification.setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_NONE);
    generator.initialize(specification.build());
    return generator.generateKeyPair();
  }

  static String hostname(String value) {
    if (value == null || value.isEmpty() || !value.equals(value.trim())) throw new IllegalArgumentException("Invalid certificate host");
    String host = IDN.toASCII(value, IDN.USE_STD3_ASCII_RULES).toLowerCase(Locale.ROOT);
    if (host.endsWith(".")) host = host.substring(0, host.length() - 1);
    if (host.isEmpty() || host.length() > 253 || host.indexOf(':') >= 0 || host.matches("[0-9.]+")) {
      throw new IllegalArgumentException("Expected a DNS certificate host");
    }
    for (String label : host.split("\\.", -1)) {
      if (label.isEmpty() || label.length() > 63 || label.startsWith("-") || label.endsWith("-")) {
        throw new IllegalArgumentException("Invalid certificate host");
      }
    }
    return host;
  }

  X509Certificate serverCertificate(String host, long now) throws Exception {
    host = hostname(host);
    root.checkValidity(new Date(now));
    return issue(issuer, new X500Name(root.getSubjectX500Principal().getName()), server.getPublic(),
        new X500Name("CN=WZ local TLS endpoint"), now - 60_000L,
        Math.min(now + 2L * 3_600_000L, root.getNotAfter().getTime()), host, false, false);
  }

  ClientIdentity clientIdentity() throws Exception {
    long now = System.currentTimeMillis();
    root.checkValidity(new Date(now));
    X509Certificate leaf = issue(issuer, new X500Name(root.getSubjectX500Principal().getName()), client.getPublic(),
        new X500Name("CN=WZ local TLS client"), now - 60_000L,
        // Android caches the client credential for the life of the process, by origin.
        // Only the local server accepts this key. Short-lived server leaves rotate independently.
        root.getNotAfter().getTime(), null, false, true);
    return new ClientIdentity(client.getPrivate(), new X509Certificate[] { leaf, root });
  }

  public static final class ClientIdentity {
    public final PrivateKey privateKey;
    public final X509Certificate[] chain;
    ClientIdentity(PrivateKey key, X509Certificate[] chain) { privateKey = key; this.chain = chain; }
  }

  static X509Certificate issue(PrivateKey key, X500Name issuer, java.security.PublicKey publicKey,
      X500Name subject, long from, long until, String host, boolean ca, boolean client) throws Exception {
    JcaX509v3CertificateBuilder builder = new JcaX509v3CertificateBuilder(issuer,
        new BigInteger(159, RANDOM).add(BigInteger.ONE), new Date(from), new Date(until), subject, publicKey);
    builder.addExtension(Extension.basicConstraints, true, ca ? new BasicConstraints(0) : new BasicConstraints(false));
    builder.addExtension(Extension.keyUsage, true, new KeyUsage(ca ? KeyUsage.keyCertSign : KeyUsage.digitalSignature));
    if (!ca) builder.addExtension(Extension.extendedKeyUsage, true,
        new ExtendedKeyUsage(client ? KeyPurposeId.id_kp_clientAuth : KeyPurposeId.id_kp_serverAuth));
    if (host != null) builder.addExtension(Extension.subjectAlternativeName, false,
        new GeneralNames(new GeneralName(GeneralName.dNSName, host)));
    return new JcaX509CertificateConverter().getCertificate(
        builder.build(new JcaContentSignerBuilder("SHA256withECDSA").build(key)));
  }

  private static boolean matchesSni(String host, SSLSession session) {
    if (!(session instanceof ExtendedSSLSession)) return false;
    java.util.List<SNIServerName> names = ((ExtendedSSLSession) session).getRequestedServerNames();
    return names.size() == 1 && names.get(0) instanceof SNIHostName &&
        host.equalsIgnoreCase(((SNIHostName) names.get(0)).getAsciiName());
  }

  KeyManager serverKeys(String host, X509Certificate leaf, java.util.function.BooleanSupplier current) {
    return new X509ExtendedKeyManager() {
      private String choose(String type) { return current.getAsBoolean() && "EC".equals(type) ? "gateway" : null; }
      @Override public String chooseServerAlias(String type, java.security.Principal[] issuers, Socket socket) {
        return socket instanceof SSLSocket && matchesSni(host, ((SSLSocket) socket).getHandshakeSession()) ? choose(type) : null;
      }
      @Override public String chooseEngineServerAlias(String type, java.security.Principal[] issuers, SSLEngine engine) {
        return matchesSni(host, engine.getHandshakeSession()) ? choose(type) : null;
      }
      @Override public String[] getServerAliases(String type, java.security.Principal[] issuers) {
        String alias = choose(type); return alias == null ? null : new String[] { alias };
      }
      @Override public X509Certificate[] getCertificateChain(String alias) {
        return "gateway".equals(alias) && current.getAsBoolean() ? new X509Certificate[] { leaf, root } : null;
      }
      @Override public PrivateKey getPrivateKey(String alias) { return "gateway".equals(alias) && current.getAsBoolean() ? server.getPrivate() : null; }
      @Override public String[] getClientAliases(String type, java.security.Principal[] issuers) { return null; }
      @Override public String chooseClientAlias(String[] types, java.security.Principal[] issuers, Socket socket) { return null; }
    };
  }

  boolean ownsServer(X509Certificate leaf) { return java.util.Arrays.equals(leaf.getPublicKey().getEncoded(), server.getPublic().getEncoded()); }
  boolean ownsClient(X509Certificate leaf) { return java.util.Arrays.equals(leaf.getPublicKey().getEncoded(), client.getPublic().getEncoded()); }
  public X509Certificate certificate() { return root; }

  java.util.List<X509Certificate> verifyServer(X509Certificate[] chain, String host, long now)
      throws java.security.cert.CertificateException {
    String canonical;
    try { canonical = hostname(host); }
    catch (IllegalArgumentException error) { throw new java.security.cert.CertificateException("Invalid local gateway host", error); }
    if (chain.length == 0 || chain.length > 2 || !ownsServer(chain[0]) ||
        (chain.length == 2 && !root.equals(chain[1]))) throw new java.security.cert.CertificateException("Wrong local gateway identity");
    root.checkValidity(new Date(now));
    X509Certificate leaf = chain[0];
    leaf.checkValidity(new Date(now));
    if (leaf.getBasicConstraints() != -1 || leaf.getKeyUsage() == null || !leaf.getKeyUsage()[0]
        || leaf.getExtendedKeyUsage() == null || !leaf.getExtendedKeyUsage().contains("1.3.6.1.5.5.7.3.1")) {
      throw new java.security.cert.CertificateException("Wrong local gateway certificate purpose");
    }
    java.util.Collection<java.util.List<?>> names = leaf.getSubjectAlternativeNames();
    if (names == null || names.size() != 1 || !names.iterator().next().equals(java.util.Arrays.asList(2, canonical))) {
      throw new java.security.cert.CertificateException("Wrong local gateway certificate host");
    }
    try {
      java.security.cert.CertPath path = java.security.cert.CertificateFactory.getInstance("X.509")
          .generateCertPath(java.util.Collections.singletonList(leaf));
      java.security.cert.PKIXParameters parameters = new java.security.cert.PKIXParameters(
          java.util.Collections.singleton(new java.security.cert.TrustAnchor(root, null)));
      parameters.setRevocationEnabled(false); // The private issuer signs only short-lived local endpoints.
      parameters.setDate(new Date(now));
      java.security.cert.CertPathValidator.getInstance("PKIX").validate(path, parameters);
    } catch (GeneralSecurityException error) { throw new java.security.cert.CertificateException("Invalid local gateway chain", error); }
    return java.util.Arrays.asList(leaf, root);
  }
}
