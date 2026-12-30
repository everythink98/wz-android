#pragma once

#include <cstdint>
#include <functional>
#include <string_view>
#include <vector>

namespace yt {

enum class ProxyKind : int { Http = 1, Socks5 = 2 };

struct Proxy final {
    ProxyKind kind{};
    int port = 0;
    std::vector<uint8_t> user, password;
    ~Proxy();
};

// The caller owns the connected, nonblocking fd. On failure it must close it.
// Successful return leaves the first byte of the origin protocol unread.
void establishProxy(const Proxy& proxy, int fd, std::string_view host, int port,
                    const std::function<void(short)>& wait);

} // namespace yt
