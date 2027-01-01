#include "../../core/webview_capabilities.hpp"
#include <openssl/bytestring.h>
#include <openssl/ssl.h>
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <string_view>
#include <vector>

#define CHECK(expr) do { if (!(expr)) { \
    std::fprintf(stderr, "ClientHello line %d: %s\n", __LINE__, #expr); std::exit(1); \
} } while (false)

namespace {
size_t measured;

struct Hello {
    size_t unpadded;
    uint16_t last;
    size_t finalSize, padding;
    bool operator==(const Hello&) const = default;
};

// Use the real extension writer. No server, key fixture or network is needed.
// TLS 1.2 keeps the base length below 255 and makes SCT the last extension
// written when there is no extra GREASE extension.
Hello measure(bool grease, size_t protocolBytes, bool callback = true, bool suppressSignature = false) {
    bssl::UniquePtr<SSL_CTX> ctx(SSL_CTX_new(TLS_method()));
    CHECK(ctx);
    measured = 0;
    SSL_CTX_set_grease_enabled(ctx.get(), grease);
    SSL_CTX_set_suppress_signature_grease(ctx.get(), suppressSignature);
    if (callback) {
        SSL_CTX_set_client_hello_padding(ctx.get(), [](size_t n) {
            CHECK(measured == 0);
            measured = n;
            return yt::webview::clientHelloPadding(n);
        });
    }
    bssl::UniquePtr<SSL> ssl(SSL_new(ctx.get()));
    CHECK(ssl && SSL_set_max_proto_version(ssl.get(), TLS1_2_VERSION));
    if (protocolBytes) {
        std::vector<uint8_t> list;
        while (protocolBytes) {
            size_t size = std::min<size_t>(protocolBytes, 200);
            if (protocolBytes - size == 1) --size;
            CHECK(size >= 2);
            list.push_back(static_cast<uint8_t>(size - 1));
            list.insert(list.end(), size - 1, protocolBytes > 200 ? 'a' : 'b');
            protocolBytes -= size;
        }
        CHECK(SSL_set_alpn_protos(ssl.get(), list.data(), list.size()) == 0);
    } else {
        SSL_enable_signed_cert_timestamps(ssl.get());
    }
    SSL_set_bio(ssl.get(), BIO_new(BIO_s_mem()), BIO_new(BIO_s_mem()));
    const int rc = SSL_connect(ssl.get());
    CHECK(rc < 0 && SSL_get_error(ssl.get(), rc) == SSL_ERROR_WANT_READ);
    uint8_t wire[1024];
    const int count = BIO_read(SSL_get_wbio(ssl.get()), wire, sizeof(wire));
    CHECK(count > 9 && wire[0] == 22 && wire[5] == 1);
    SSL_CLIENT_HELLO hello{};
    CHECK(SSL_parse_client_hello(ssl.get(), &hello, wire + 9, count - 9));
    CBS fields, body;
    CBS_init(&fields, hello.extensions, hello.extensions_len);
    uint16_t last = 0;
    size_t finalSize = 0, padding = 0;
    while (CBS_len(&fields)) {
        CHECK(CBS_get_u16(&fields, &last) && CBS_get_u16_length_prefixed(&fields, &body));
        finalSize = CBS_len(&body);
        if (last == TLSEXT_TYPE_padding) {
            CHECK(!padding && finalSize && !CBS_len(&fields));
            CHECK(std::all_of(CBS_data(&body), CBS_data(&body) + finalSize, [](uint8_t b){ return b == 0; }));
            padding = finalSize;
        }
    }
    const size_t unpadded = size_t(count) - 5 - (padding ? 4 + padding : 0);
    std::printf("unpadded=%zu last_type=%u last_length=%zu padding=%zu\n",
                unpadded, unsigned(last), finalSize, padding);
    if (callback) CHECK(unpadded == measured);
    return {unpadded, last, finalSize, padding};
}
}

int main(int argc, char** argv) {
    CHECK(argc == 2);
    const std::string_view mode = argv[1];
    if (mode == "lengths") {
        const auto small = measure(false, 2);
        CHECK(small.finalSize && !small.padding);
        const size_t base = small.unpadded - 2;
        CHECK(base < 254);
        for (size_t n : {255, 256, 507, 508, 509, 510, 511, 512}) {
            const size_t expected = n == 256 ? 252 : (n == 255 || n == 512) ? 0 : 1;
            const auto hello = measure(false, n - base);
            CHECK(hello.unpadded == n && hello.finalSize && hello.padding == expected);
        }
    } else if (mode == "grease") {
        // Production always enables extension GREASE, including when the
        // observed WebView omits GREASE from its signature algorithms.
        for (bool suppress : {false, true}) {
            const auto hello = measure(true, 0, true, suppress);
            CHECK(hello.unpadded < 256 && !hello.padding);
            CHECK(yt::webview::isGrease(hello.last) && hello.finalSize == 1);
        }
    } else {
        CHECK(mode == "empty");
        // Outside the RFC 7685 range, the callback must leave BoringSSL's
        // handling of a trailing empty SCT unchanged. Disable GREASE to expose
        // the SCT. Upstream may itself add one padding byte.
        const auto baseline = measure(false, 0, false);
        CHECK(baseline.unpadded < 256);
        CHECK((baseline.last == TLSEXT_TYPE_certificate_timestamp && !baseline.finalSize && !baseline.padding) ||
              (baseline.last == TLSEXT_TYPE_padding && baseline.padding == 1));
        CHECK(measure(false, 0) == baseline);
    }
}
