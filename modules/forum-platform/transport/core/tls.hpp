#pragma once

#ifdef __ANDROID__
#include <jni.h>
#endif
#include <openssl/ssl.h>

#include <cstdint>
#include <functional>
#include <span>
#include <string>
#include <vector>

namespace yt {

struct TlsResult {
    bssl::UniquePtr<SSL> ssl;
    std::string protocol;
    bool accepted = false;
    // An authenticated ECH rejection never yields an application socket.
    // An empty retry list then indicates that the server disabled ECH.
    bool rejected = false;
    std::vector<uint8_t> retry;

    // Borrowed until the next TLS operation. Consume during HTTP setup.
    std::span<const uint8_t> peerSettings() const {
        if (!ssl) return {};
        const uint8_t* data = nullptr;
        size_t size = 0;
        SSL_get0_peer_application_settings(ssl.get(), &data, &size);
        return {data, size};
    }
};

#ifdef __ANDROID__
// One handshake. The caller owns the nonblocking fd and the retry budget.
// wait(0) checks cancellation and the deadline without blocking.
TlsResult handshake(JNIEnv* env, jclass trustClass, int fd, const std::string& host,
                    const std::vector<uint8_t>& config, int capabilities,
                    const std::function<void(short)>& wait);
#endif

}  // namespace yt
