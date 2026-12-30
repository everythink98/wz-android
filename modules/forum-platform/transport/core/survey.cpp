// Inspect only the first TLS record sent by this app's WebView to a one-time
// random .localhost name. The probe never completes a TLS handshake.
#include "webview_capabilities.hpp"

#include <jni.h>
#include <openssl/bio.h>
#include <openssl/bytestring.h>
#include <openssl/ssl.h>

#include <string>
#include <vector>

namespace {
struct Probe {
    std::string local;
    int result = -1;
};

ssl_select_cert_result_t examine(const SSL_CLIENT_HELLO* ch) {
    auto* probe = static_cast<Probe*>(SSL_get_app_data(ch->ssl));
    const char* sni = SSL_get_servername(ch->ssl, TLSEXT_NAMETYPE_host_name);
    if (!probe || !sni || probe->local != sni) return ssl_select_cert_error;

    const uint8_t* ext = nullptr;
    size_t length = 0;
    if (!SSL_early_callback_ctx_extension_get(ch, TLSEXT_TYPE_signature_algorithms, &ext, &length))
        return ssl_select_cert_error;
    CBS payload, list;
    CBS_init(&payload, ext, length);
    if (!CBS_get_u16_length_prefixed(&payload, &list) || CBS_len(&payload) || !CBS_len(&list))
        return ssl_select_cert_error;
    bool standard = false;
    bool signatureGrease = false;
    int mlDsa = 0;
    while (CBS_len(&list)) {
        uint16_t value;
        if (!CBS_get_u16(&list, &value)) return ssl_select_cert_error;
        if (yt::webview::isGrease(value)) signatureGrease = true;
        if (value == SSL_SIGN_ECDSA_SECP256R1_SHA256) standard = true;
        if (value == SSL_SIGN_ML_DSA_44 || value == SSL_SIGN_ML_DSA_65 || value == SSL_SIGN_ML_DSA_87)
            ++mlDsa;
    }
    if (!standard || (mlDsa != 0 && mlDsa != 3)) return ssl_select_cert_error;
    bool advertised = SSL_early_callback_ctx_extension_get(
        ch, TLSEXT_TYPE_encrypted_client_hello, &ext, &length);
    probe->result = (advertised ? yt::webview::kEchGrease : 0)
                  | (mlDsa == 3 ? yt::webview::kMlDsa : 0)
                  | (signatureGrease ? 0 : yt::webview::kNoSignatureGrease);
    return ssl_select_cert_retry;
}
}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_yuetan_net_Transport_localCapabilities(
    JNIEnv* env, jclass, jbyteArray packet, jstring name) {
    if (!name || !packet) return -1;
    Probe probe;
    const char* p = env->GetStringUTFChars(name, nullptr);
    if (!p) return -1;
    probe.local = p;
    env->ReleaseStringUTFChars(name, p);
    if (probe.local.size() != 42 || probe.local.substr(32) != ".localhost" ||
        probe.local.substr(0, 32).find_first_not_of("0123456789abcdef") != std::string::npos)
        return -1;
    int n = env->GetArrayLength(packet);
    if (n < 6 || n > 16389) return -1;
    std::vector<uint8_t> data(n);
    env->GetByteArrayRegion(packet, 0, n, reinterpret_cast<jbyte*>(data.data()));
    if (env->ExceptionCheck()) return -1;
    bssl::UniquePtr<SSL_CTX> ctx(SSL_CTX_new(TLS_server_method()));
    if (!ctx) return -1;
    SSL_CTX_set_select_certificate_cb(ctx.get(), examine);
    bssl::UniquePtr<SSL> ssl(SSL_new(ctx.get()));
    if (!ssl) return -1;
    SSL_set_app_data(ssl.get(), &probe);
    bssl::UniquePtr<BIO> source(BIO_new_mem_buf(data.data(), n)), sink(BIO_new(BIO_s_mem()));
    if (!source || !sink) return -1;
    SSL_set_bio(ssl.get(), source.release(), sink.release());
    SSL_accept(ssl.get());
    return probe.result;
}
