#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <string_view>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
constexpr int MSG_NOSIGNAL = 0;
#else
#include <sys/socket.h>
#endif

// Use the real parser and writer with a fragmented, in-memory proxy.
namespace yt {
std::string_view incoming;
std::string outgoing;
size_t send(int, const uint8_t* data, size_t count, int) {
    outgoing.append(reinterpret_cast<const char*>(data), count);
    return count;
}
size_t recv(int, uint8_t* data, size_t count, int flags) {
    count = std::min({count, incoming.size(), size_t{7}});
    if (!count) return 0;
    std::memcpy(data, incoming.data(), count);
    if (!(flags & MSG_PEEK)) incoming.remove_prefix(count);
    return count;
}
} // namespace yt
#include "../../core/proxy.cpp"

#define CHECK(expr) do { if (!(expr)) { \
    std::fprintf(stderr, "proxy test line %d: %s\n", __LINE__, #expr); std::exit(1); \
} } while (false)

std::string handshake(const yt::Proxy& proxy, std::string_view response) {
    yt::outgoing.clear();
    yt::incoming = response;
    try {
        yt::establishProxy(proxy, 1, "forum.example", 443, [](short) {});
        return "OK";
    } catch (const std::runtime_error& e) {
        return e.what();
    }
}

int main() {
    yt::Proxy proxy;
    proxy.kind = yt::ProxyKind::Http;
    for (auto version : {"1.1", "1.0"}) {
        std::string reply = std::string("HTTP/") + version + " 200 Connection established\r\n\r\nTLS";
        auto result = handshake(proxy, reply);
        if (result != "OK") {
            std::fprintf(stderr, "HTTP/%s 200 CONNECT failed: %s\n", version, result.c_str());
            return 1;
        }
        CHECK(yt::outgoing.starts_with("CONNECT forum.example:443 HTTP/1.1\r\n"));
        CHECK(yt::incoming == "TLS");
    }
    CHECK(handshake(proxy, "HTTP/1.0 407 Authentication Required\r\n\r\n") == "PROXY_REJECTED");
    CHECK(handshake(proxy, "HTTP/1.2 200 OK\r\n\r\n") == "PROXY_PROTOCOL");
    CHECK(handshake(proxy, "HTTP/1.0 2000 OK\r\n\r\n") == "PROXY_PROTOCOL");
    CHECK(handshake(proxy, "HTTP/1.0 100 Continue\r\n\r\n") == "PROXY_PROTOCOL");

    proxy.kind = yt::ProxyKind::Socks5;
    const std::string success("\x05\x00\x05\x00\x00\x03", 6);
    for (std::string bound : {"relay.example.", "local_proxy", ""}) {
        const auto reply = success + static_cast<char>(bound.size()) + bound + std::string("\0\0TLS", 5);
        CHECK(handshake(proxy, reply) == "OK");
        CHECK(yt::incoming == "TLS");
        CHECK(yt::outgoing.ends_with("forum.example\x01\xbb"));
    }
    CHECK(handshake(proxy, success + "\x06short") == "PROXY_IO");
    CHECK(handshake(proxy, std::string_view("\x05\x00\x05\x00\x00\x02",6)) == "PROXY_PROTOCOL");
    CHECK(handshake(proxy, "\x05\x02") == "PROXY_PROTOCOL");
    CHECK(yt::outgoing == std::string("\x05\x01\x00", 3));
    proxy.user = {'u'};
    proxy.password = {' '};
    CHECK(handshake(proxy, std::string_view("\x05\x00", 2)) == "PROXY_PROTOCOL");
    CHECK(yt::outgoing == "\x05\x01\x02");
}
