// Inspect only the first TLS record sent by this app's WebView to a one-time
// random .localhost name. The probe never completes a TLS handshake.
#include "webview_capabilities.hpp"

#include <jni.h>
#include <openssl/bio.h>
#include <openssl/bytestring.h>
#include <openssl/ssl.h>

#include <algorithm>
#include <string>
#include <vector>

namespace {
struct Probe {
    std::string local;
    int result = -1;
};

// A missing optional extension is an empty list. A malformed one invalidates
// the entire sample, so it can never be cached as an observed absence.
bool extensionList(const SSL_CLIENT_HELLO* ch, uint16_t type, CBS* list, bool optional = false) {
    const uint8_t* ext = nullptr;
    size_t length = 0;
    if (!SSL_early_callback_ctx_extension_get(ch, type, &ext, &length)) {
        CBS_init(list, nullptr, 0);
        return optional;
    }
    CBS payload;
    CBS_init(&payload, ext, length);
    return CBS_get_u16_length_prefixed(&payload, list) && !CBS_len(&payload) && CBS_len(list);
}

int alpsPreference(const SSL_CLIENT_HELLO* ch) {
    int result = yt::webview::kNoAlps;
    for (auto type : {TLSEXT_TYPE_application_settings_old, TLSEXT_TYPE_application_settings}) {
        CBS list;
        if (!extensionList(ch, type, &list, true)) return -1;
        while (CBS_len(&list)) {
            CBS protocol;
            if (!CBS_get_u8_length_prefixed(&list, &protocol) || !CBS_len(&protocol)) return -1;
            if (!CBS_mem_equal(&protocol, reinterpret_cast<const uint8_t*>("h2"), 2)) continue;
            if (result != yt::webview::kNoAlps) return -1;
            result = type == TLSEXT_TYPE_application_settings_old ? yt::webview::kLegacyAlps : 0;
        }
    }
    return result;
}

int groupPreference(const SSL_CLIENT_HELLO* ch) {
    CBS groups, shares;
    if (!extensionList(ch, TLSEXT_TYPE_supported_groups, &groups) ||
        !extensionList(ch, TLSEXT_TYPE_key_share, &shares)) return -1;
    bool x25519 = false, hybrid = false;
    while (CBS_len(&groups)) {
        uint16_t group;
        if (!CBS_get_u16(&groups, &group)) return -1;
        if (group == SSL_GROUP_X25519) x25519 = true;
        if (group == SSL_GROUP_X25519_MLKEM768) hybrid = true;
    }
    bool x25519Share = false, hybridShare = false;
    while (CBS_len(&shares)) {
        uint16_t group;
        CBS bytes;
        if (!CBS_get_u16(&shares, &group) || !CBS_get_u16_length_prefixed(&shares, &bytes) ||
            !CBS_len(&bytes)) return -1;
        if (group == SSL_GROUP_X25519) x25519Share = true;
        if (group == SSL_GROUP_X25519_MLKEM768) hybridShare = true;
    }
    // Only adapt the hybrid offer on top of a confirmed X25519 baseline.
    // Group support does not imply an initial share. Never copy key data.
    if (!x25519 || !x25519Share || (hybridShare && !hybrid)) return -1;
    if (!hybrid) return yt::webview::kNoHybridGroup;
    return hybridShare ? 0 : yt::webview::kHybridGroupOnly;
}

ssl_select_cert_result_t examine(const SSL_CLIENT_HELLO* ch) {
    auto* probe = static_cast<Probe*>(SSL_get_app_data(ch->ssl));
    const char* sni = SSL_get_servername(ch->ssl, TLSEXT_NAMETYPE_host_name);
    if (!probe || !sni || probe->local != sni) return ssl_select_cert_error;

    const int alps = alpsPreference(ch);
    const int groups = groupPreference(ch);
    CBS list;
    if (alps < 0 || groups < 0 || !extensionList(ch, TLSEXT_TYPE_signature_algorithms, &list))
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
    const uint8_t* ext = nullptr;
    size_t length = 0;
    bool advertised = SSL_early_callback_ctx_extension_get(
        ch, TLSEXT_TYPE_encrypted_client_hello, &ext, &length);
    const size_t ech = advertised ? yt::webview::kExtensionHeader + length : 0;
    size_t padding = 0;
    if (SSL_early_callback_ctx_extension_get(ch, TLSEXT_TYPE_padding, &ext, &length)) {
        if (!length || !std::all_of(ext, ext + length, [](uint8_t b) { return b == 0; }))
            return ssl_select_cert_error;
        padding = yt::webview::kExtensionHeader + length;
    }
    const int policy = yt::webview::paddingObservation(
        SSL3_HM_HEADER_LENGTH + ch->client_hello_len, padding, ech);
    if (policy < 0) return ssl_select_cert_error;
    probe->result = alps | groups | policy | (advertised ? yt::webview::kEchGrease : 0)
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
    if (probe.local.size() != 23 || probe.local.substr(13) != ".localhost" ||
        probe.local.substr(0, 13).find_first_not_of("0123456789abcdefghijklmnopqrstuvwxyz") != std::string::npos)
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
