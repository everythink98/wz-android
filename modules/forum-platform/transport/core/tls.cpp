#include "tls.hpp"
#include "webview_capabilities.hpp"

#include <brotli/decode.h>
#include <openssl/err.h>
#include <openssl/nid.h>
#include <openssl/pool.h>
#include <openssl/x509.h>
#include <poll.h>

#include <cstring>
#include <iterator>
#include <memory>
#include <stdexcept>
#include <string_view>

namespace yt {
namespace {

void require(bool ok, const char* error) {
    if (!ok) throw std::runtime_error(error);
}

constexpr size_t kMaxDnsName = 253;

// The input is an ASCII DNS identity. Literal IPs require a different SAN
// type and cannot be offered as DNS SNI. Apply RFC 9849 section 6.1.7 to both names.
constexpr bool validDnsName(std::string_view name) {
    if (name.empty() || name.size() > kMaxDnsName ||
        name.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-")
            != std::string_view::npos) return false;
    for (;;) {
        const auto dot = name.find('.');
        const auto label = name.substr(0, dot);
        if (label.empty() || label.size() > 63 || label.front() == '-' || label.back() == '-')
            return false;
        if (dot == std::string_view::npos) break;
        name.remove_prefix(dot + 1);
    }
    if (name.starts_with("0x") || name.starts_with("0X"))
        return name.find_first_not_of("0123456789abcdefABCDEF", 2) != std::string_view::npos;
    return name.find_first_not_of("0123456789") != std::string_view::npos;
}

int decompressCertificate(SSL*, CRYPTO_BUFFER** output, size_t size, const uint8_t* input,
                          size_t inputSize) {
    if (size == 0 || size > (1u << 20)) return 0;
    uint8_t* dest = nullptr;
    bssl::UniquePtr<CRYPTO_BUFFER> bytes(CRYPTO_BUFFER_alloc(&dest, size));
    std::unique_ptr<BrotliDecoderState, decltype(&BrotliDecoderDestroyInstance)> decoder(
        BrotliDecoderCreateInstance(nullptr, nullptr, nullptr), BrotliDecoderDestroyInstance);
    if (!bytes || !decoder) return 0;
    auto result = BrotliDecoderDecompressStream(decoder.get(), &inputSize, &input, &size,
                                               &dest, nullptr);
    if (result != BROTLI_DECODER_RESULT_SUCCESS || inputSize != 0 || size != 0) return 0;
    *output = bytes.release();
    return 1;
}

enum class Identity { None, Origin, EchPublicName, BadName, Untrusted, BridgeError };

struct Verification {
    JNIEnv* env;
    jclass trustClass;
    const std::string& host;
    Identity identity = Identity::None;
};

int verificationSlot() {
    static const int slot = SSL_get_ex_new_index(0, nullptr, nullptr, nullptr, nullptr);
    return slot;
}

jbyteArray toJavaBytes(JNIEnv* env, const uint8_t* data, size_t size) {
    if (size == 0 || size > INT32_MAX) return nullptr;
    auto bytes = env->NewByteArray(static_cast<jsize>(size));
    if (!bytes) return nullptr;
    env->SetByteArrayRegion(bytes, 0, static_cast<jsize>(size), reinterpret_cast<const jbyte*>(data));
    return env->ExceptionCheck() ? nullptr : bytes;
}

// All local references belong to verifyPeer's frame, including on JNI failure.
Identity verifyChain(SSL* ssl, const Verification& ctx, const char* name, Identity target) {
    JNIEnv* env = ctx.env;
    auto* chain = SSL_get0_peer_certificates(ssl);
    const size_t count = sk_CRYPTO_BUFFER_num(chain);
    const SSL_CIPHER* cipher = SSL_get_pending_cipher(ssl);
    if (!cipher || count == 0 || count > INT32_MAX) return Identity::Untrusted;

    auto verify = env->GetStaticMethodID(ctx.trustClass, "verify",
        "([[BLjava/lang/String;Ljava/lang/String;[B[B)Z");
    if (!verify) return Identity::BridgeError;
    auto byteArray = env->FindClass("[B");
    if (!byteArray) return Identity::BridgeError;
    auto certs = env->NewObjectArray(static_cast<jsize>(count), byteArray, nullptr);
    if (!certs) return Identity::BridgeError;
    for (size_t i = 0; i < count; ++i) {
        auto* der = sk_CRYPTO_BUFFER_value(chain, i);
        auto cert = toJavaBytes(env, CRYPTO_BUFFER_data(der), CRYPTO_BUFFER_len(der));
        if (!cert) return Identity::BridgeError;
        env->SetObjectArrayElement(certs, static_cast<jsize>(i), cert);
        env->DeleteLocalRef(cert);
        if (env->ExceptionCheck()) return Identity::BridgeError;
    }

    auto authType = env->NewStringUTF(SSL_CIPHER_get_kx_name(cipher));
    if (!authType) return Identity::BridgeError;
    auto host = env->NewStringUTF(name);
    if (!host) return Identity::BridgeError;
    const uint8_t* data = nullptr;
    size_t size = 0;
    SSL_get0_ocsp_response(ssl, &data, &size);
    auto ocsp = toJavaBytes(env, data, size);
    if (size && !ocsp) return Identity::BridgeError;
    SSL_get0_signed_cert_timestamp_list(ssl, &data, &size);
    auto sct = toJavaBytes(env, data, size);
    if (size && !sct) return Identity::BridgeError;
    jboolean trusted = env->CallStaticBooleanMethod(ctx.trustClass, verify, certs, authType,
                                                   host, ocsp, sct);
    if (env->ExceptionCheck()) return Identity::BridgeError;
    return trusted == JNI_TRUE ? target : Identity::Untrusted;
}

ssl_verify_result_t verifyPeer(SSL* ssl, uint8_t* alert) {
    auto* ctx = static_cast<Verification*>(SSL_get_ex_data(ssl, verificationSlot()));
    *alert = SSL_AD_BAD_CERTIFICATE;
    if (!ctx) return ssl_verify_invalid;
    const char* overrideName = nullptr;
    size_t len = 0;
    SSL_get0_ech_name_override(ssl, &overrideName, &len);
    // BoringSSL validates the public name as DNS when selecting an ECHConfig.
    // The returned buffer has an explicit length and no NUL terminator.
    char publicName[kMaxDnsName + 1] = {};
    const char* name = ctx->host.c_str();
    if (len) {
        if (!validDnsName({overrideName, len})) {
            ctx->identity = Identity::BadName;
            return ssl_verify_invalid;
        }
        std::memcpy(publicName, overrideName, len);
        name = publicName;
    }
    bssl::UniquePtr<X509> leaf(SSL_get_peer_certificate(ssl));
    if (!leaf || X509_check_host(leaf.get(), name, len ? len : ctx->host.size(),
                                 X509_CHECK_FLAG_NEVER_CHECK_SUBJECT, nullptr) != 1) {
        ctx->identity = Identity::BadName;
        return ssl_verify_invalid;
    }

    JNIEnv* env = ctx->env;
    ctx->identity = Identity::BridgeError;
    if (env->PushLocalFrame(10) == JNI_OK) {
        ctx->identity = verifyChain(ssl, *ctx, name, len ? Identity::EchPublicName : Identity::Origin);
        env->PopLocalFrame(nullptr);
    }
    if (env->ExceptionCheck()) {
        env->ExceptionClear();
        ctx->identity = Identity::BridgeError;
    }
    if (ctx->identity == Identity::BridgeError) *alert = SSL_AD_INTERNAL_ERROR;
    return ctx->identity == Identity::Origin || ctx->identity == Identity::EchPublicName
            ? ssl_verify_ok : ssl_verify_invalid;
}

void configure(SSL* ssl, const std::vector<uint8_t>& config, int capabilities) {
    require(SSL_set_min_proto_version(ssl, TLS1_2_VERSION) &&
            SSL_set_max_proto_version(ssl, TLS1_3_VERSION), "TLS_CONFIG");
    const uint16_t groups[] = {SSL_GROUP_X25519_MLKEM768, SSL_GROUP_X25519,
                               SSL_GROUP_SECP256R1, SSL_GROUP_SECP384R1};
    // The initial shares are a subsequence of the supported groups. BoringSSL
    // generates fresh shares, including when the server selects a deferred group.
    const size_t firstGroup = (capabilities & webview::kNoHybridGroup) ? 1 : 0;
    const size_t firstShare = (capabilities & webview::kGroupMask) ? 1 : 0;
    require(SSL_set1_group_ids(ssl, groups + firstGroup, std::size(groups) - firstGroup) &&
            SSL_set1_client_key_shares(ssl, groups + firstShare, 2 - firstShare) &&
            SSL_set_strict_cipher_list(ssl, "ALL:!aPSK:!ECDSA+SHA1:!3DES"), "TLS_CONFIG");
    const uint16_t algorithms[] = {
        SSL_SIGN_ML_DSA_44, SSL_SIGN_ML_DSA_65, SSL_SIGN_ML_DSA_87,
        SSL_SIGN_ECDSA_SECP256R1_SHA256, SSL_SIGN_RSA_PSS_RSAE_SHA256, SSL_SIGN_RSA_PKCS1_SHA256,
        SSL_SIGN_ECDSA_SECP384R1_SHA384, SSL_SIGN_RSA_PSS_RSAE_SHA384, SSL_SIGN_RSA_PKCS1_SHA384,
        SSL_SIGN_RSA_PSS_RSAE_SHA512, SSL_SIGN_RSA_PKCS1_SHA512};
    const size_t first = (capabilities & webview::kMlDsa) ? 0 : 3;
    require(SSL_set_verify_algorithm_prefs(ssl, algorithms + first, std::size(algorithms) - first),
            "TLS_CONFIG");
    const uint8_t alpn[] = {2, 'h', '2', 8, 'h', 't', 't', 'p', '/', '1', '.', '1'};
    require(SSL_set_alpn_protos(ssl, alpn, sizeof(alpn)) == 0, "TLS_ALPN");
    if (!(capabilities & webview::kNoAlps)) {
        SSL_set_alps_use_new_codepoint(ssl, !(capabilities & webview::kLegacyAlps));
        require(SSL_add_application_settings(ssl, alpn + 1, 2, nullptr, 0), "TLS_ALPS");
    }
    SSL_enable_ocsp_stapling(ssl);
    SSL_enable_signed_cert_timestamps(ssl);
    SSL_set_permute_extensions(ssl, 1);
    if (config.empty()) {
        SSL_set_enable_ech_grease(ssl, (capabilities & webview::kEchGrease) != 0);
    } else {
        SSL_set_reject_unusable_ech_config(ssl, 1);
        require(SSL_set1_ech_config_list(ssl, config.data(), config.size()), "TLS_ECH_CONFIG");
    }
}

std::string negotiatedProtocol(const SSL* ssl) {
    const uint8_t* selected = nullptr;
    unsigned len = 0;
    SSL_get0_alpn_selected(ssl, &selected, &len);
    std::string_view protocol = len ? std::string_view(reinterpret_cast<const char*>(selected), len)
                                    : std::string_view("http/1.1");
    if (protocol == "h2") {
        if (SSL_version(ssl) == TLS1_2_VERSION) {
            auto* cipher = SSL_get_current_cipher(ssl);
            require(cipher && SSL_CIPHER_is_aead(cipher) &&
                    SSL_CIPHER_get_kx_nid(cipher) == NID_kx_ecdhe, "TLS_H2_CIPHER");
        }
    } else {
        require(protocol == "http/1.1" && !SSL_has_application_settings(ssl), "TLS_ALPN");
    }
    return std::string(protocol);
}

}  // namespace

TlsResult handshake(JNIEnv* env, jclass trustClass, int fd, const std::string& host,
                    const std::vector<uint8_t>& config, int capabilities,
                    const std::function<void(short)>& wait) {
    wait(0);
    require(env && trustClass, "TLS_TRUST_BRIDGE");
    require(validDnsName(host), "TLS_HOSTNAME");
    Verification verify{env, trustClass, host};
    bssl::UniquePtr<SSL_CTX> ctx(SSL_CTX_new(TLS_client_method()));
    require(ctx && SSL_CTX_add_cert_compression_alg(ctx.get(), TLSEXT_cert_compression_brotli,
                                                    nullptr, decompressCertificate), "TLS_CONFIG");
    SSL_CTX_set_grease_enabled(ctx.get(), 1);
    SSL_CTX_set_suppress_signature_grease(ctx.get(),
                                          (capabilities & webview::kNoSignatureGrease) != 0);
    if (capabilities & webview::kClientHelloPadding)
        SSL_CTX_set_client_hello_padding(ctx.get(), webview::clientHelloPadding);
    bssl::UniquePtr<SSL> ssl(SSL_new(ctx.get()));
    SSL* s = ssl.get();
    require(s && SSL_set_tlsext_host_name(s, host.c_str()) && SSL_set_fd(s, fd) &&
            verificationSlot() >= 0 && SSL_set_ex_data(s, verificationSlot(), &verify), "TLS_CONFIG");
    SSL_set_custom_verify(s, SSL_VERIFY_PEER, verifyPeer);
    configure(s, config, capabilities);

    for (;;) {
        ERR_clear_error();
        int rc = SSL_connect(s);
        if (rc == 1) break;
        const int error = SSL_get_error(s, rc);
        if (error == SSL_ERROR_WANT_READ || error == SSL_ERROR_WANT_WRITE) {
            wait(error == SSL_ERROR_WANT_READ ? POLLIN : POLLOUT);
            continue;
        }
        const uint32_t code = ERR_peek_error();
        ERR_clear_error();
        wait(0);
        if (verify.identity == Identity::BadName) throw std::runtime_error("TLS_HOSTNAME");
        if (verify.identity == Identity::Untrusted) throw std::runtime_error("TLS_CERTIFICATE");
        if (verify.identity == Identity::BridgeError) throw std::runtime_error("TLS_TRUST_BRIDGE");
        if (error == SSL_ERROR_SSL && ERR_GET_LIB(code) == ERR_LIB_SSL && !config.empty()) {
            if (ERR_GET_REASON(code) == SSL_R_UNUSABLE_ECH_CONFIG_LIST)
                throw std::runtime_error("TLS_ECH_UNSUPPORTED");
            if (ERR_GET_REASON(code) == SSL_R_ECH_REJECTED &&
                verify.identity == Identity::EchPublicName) {
                const uint8_t* data = nullptr;
                size_t size = 0;
                SSL_get0_ech_retry_configs(s, &data, &size);
                TlsResult rejected;
                rejected.rejected = true;
                if (size) rejected.retry.assign(data, data + size);
                return rejected;
            }
        }
        throw std::runtime_error("TLS_HANDSHAKE");
    }

    wait(0);
    require(verify.identity == Identity::Origin && SSL_get_verify_result(s) == X509_V_OK,
            "TLS_CERTIFICATE");
    TlsResult result;
    result.accepted = SSL_ech_accepted(s);
    require(result.accepted == !config.empty(), "TLS_HANDSHAKE");
    result.protocol = negotiatedProtocol(s);
    require(SSL_set_ex_data(s, verificationSlot(), nullptr), "TLS_CONFIG");
    result.ssl = std::move(ssl);
    return result;
}

}  // namespace yt
