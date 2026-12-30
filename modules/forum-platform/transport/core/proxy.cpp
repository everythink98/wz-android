#include "proxy.hpp"

#include <boost/asio/buffer.hpp>
#include <boost/beast/core/detail/base64.hpp>
#include <boost/beast/http/empty_body.hpp>
#include <boost/beast/http/parser.hpp>
#include <boost/locale/utf.hpp>

#include <poll.h>
#include <sys/socket.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <span>
#include <stdexcept>
#include <string>

namespace yt {
namespace {
namespace http = boost::beast::http;
namespace base64 = boost::beast::detail::base64;
using Bytes = std::span<const uint8_t>;

void eraseBytes(std::span<uint8_t> bytes) noexcept {
    volatile uint8_t* p = bytes.data();
    for (size_t i = 0; i < bytes.size(); ++i) p[i] = 0;
}

// Allocate each credential-bearing buffer exactly once and erase it on all exits.
struct Message {
    std::vector<uint8_t> data;
    explicit Message(size_t size) : data(size) {}
    Message(const Message&) = delete;
    ~Message() { eraseBytes(data); }
};

void protocol(bool ok) {
    if (!ok) throw std::runtime_error("PROXY_PROTOCOL");
}

void accepted(bool ok) {
    if (!ok) throw std::runtime_error("PROXY_REJECTED");
}

bool validText(Bytes text, size_t limit) {
    if (text.size() > limit) return false;
    namespace utf = boost::locale::utf;
    for (auto it = text.begin(); it != text.end();) {
        const auto c = utf::utf_traits<uint8_t>::decode(it, text.end());
        if (!utf::is_valid_codepoint(c) || c < 32 || c == 127) return false;
    }
    return true;
}

bool validDestination(std::string_view name) {
    if (name.empty() || name.size() > 253 || name.find('.') == name.npos) return false;
    for (;;) {
        size_t dot = name.find('.');
        auto label = name.substr(0, dot);
        if (label.empty() || label.size() > 63 || label.front() == '-' || label.back() == '-') return false;
        for (char c : label) {
            if (c != '-' && !(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z')
                    && !(c >= '0' && c <= '9')) return false;
        }
        if (dot == name.npos) return label.find_first_not_of("0123456789") != name.npos;
        name.remove_prefix(dot + 1);
    }
}

struct Channel {
    int fd;
    const std::function<void(short)>& wait;

    template<class Operation>
    size_t transfer(short event, Operation operation) const {
        for (;;) {
            wait(0);
            auto n = operation();
            int error = errno;
            wait(0);
            if (n > 0) return static_cast<size_t>(n);
            if (n == 0) throw std::runtime_error("PROXY_IO");
            if (error == EINTR) continue;
            if (error != EAGAIN && error != EWOULDBLOCK) throw std::runtime_error("PROXY_IO");
            wait(event);
        }
    }

    void write(Bytes data) const {
        while (!data.empty()) {
            size_t n = transfer(POLLOUT, [&] { return send(fd, data.data(), data.size(), MSG_NOSIGNAL); });
            data = data.subspan(n);
        }
    }

    size_t receive(std::span<uint8_t> data, int flags) const {
        return transfer(POLLIN, [&] { return recv(fd, data.data(), data.size(), flags); });
    }

    void read(std::span<uint8_t> data) const {
        while (!data.empty()) data = data.subspan(receive(data, 0));
    }
};

void sendConnect(const Channel& channel, const Proxy& proxy, const std::string& authority) {
    // Keep the credential out of ordinary strings and header containers.
    const bool auth = !proxy.user.empty() || !proxy.password.empty();
    std::string head = "CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority;
    if (auth) head += "\r\nProxy-Authorization: Basic ";
    const size_t size = proxy.user.size() + 1 + proxy.password.size();
    const size_t encoded = auth ? base64::encoded_size(size) : 0;
    Message request(head.size() + encoded + 4);
    std::copy(head.begin(), head.end(), request.data.begin());
    if (auth) {
        Message plain(size);
        auto next = std::copy(proxy.user.begin(), proxy.user.end(), plain.data.begin());
        *next++ = ':';
        std::copy(proxy.password.begin(), proxy.password.end(), next);
        protocol(base64::encode(request.data.data() + head.size(), plain.data.data(), size) == encoded);
    }
    std::copy_n("\r\n\r\n", 4, request.data.end() - 4);
    channel.write(request.data);
}

unsigned response(const Channel& channel) {
    // Consume through CRLF CRLF only. A successful CONNECT switches protocols
    // at that byte, regardless of Content-Length or Transfer-Encoding (RFC 9110).
    constexpr size_t limit = 16 * 1024;
    std::array<uint8_t, limit> bytes;
    size_t used = 0;
    for (;;) {
        protocol(used < limit);
        auto room = std::span(bytes).subspan(used);
        size_t n = channel.receive(room, MSG_PEEK);
        std::string_view view(reinterpret_cast<const char*>(bytes.data()), used + n);
        size_t end = view.find("\r\n\r\n", used > 3 ? used - 3 : 0);
        size_t consume = end == view.npos ? n : end + 4 - used;
        channel.read(room.first(consume));
        used += consume;
        if (end != view.npos) break;
    }
    std::string_view head(reinterpret_cast<const char*>(bytes.data()), used);
    protocol(head.find("\r\n ") == head.npos && head.find("\r\n\t") == head.npos);
    http::response_parser<http::empty_body> parser;
    parser.header_limit(limit);
    parser.skip(true);
    boost::system::error_code error;
    size_t parsed = parser.put(boost::asio::buffer(bytes.data(), used), error);
    protocol(!error && parsed == used && parser.is_done());
    const auto& reply = parser.get();
    unsigned status = reply.result_int();
    protocol(reply.version() == 11 || (reply.version() == 10 && status >= 200));
    protocol(status >= 100 && status <= 599 && status != 101);
    return status;
}

void httpConnect(const Channel& channel, const Proxy& proxy, std::string_view host, int port) {
    sendConnect(channel, proxy, std::string(host) + ":" + std::to_string(port));
    for (unsigned informational = 0;; ++informational) {
        unsigned status = response(channel);
        if (status >= 200) {
            accepted(status < 300);
            return;
        }
        protocol(informational < 8);
    }
}

void socksAuth(const Channel& channel, const Proxy& proxy) {
    const uint8_t method = proxy.user.empty() ? 0 : 2;
    channel.write(std::array<uint8_t, 3>{5, 1, method});
    std::array<uint8_t, 2> reply;
    channel.read(reply);
    protocol(reply[0] == 5);
    accepted(reply[1] != 0xff);
    protocol(reply[1] == method); // Never negotiate down to anonymous access.
    if (method == 0) return;
    {
        Message auth(3 + proxy.user.size() + proxy.password.size());
        auto out = auth.data.begin();
        *out++ = 1;
        *out++ = static_cast<uint8_t>(proxy.user.size());
        out = std::copy(proxy.user.begin(), proxy.user.end(), out);
        *out++ = static_cast<uint8_t>(proxy.password.size());
        std::copy(proxy.password.begin(), proxy.password.end(), out);
        channel.write(auth.data);
    }
    channel.read(reply);
    protocol(reply[0] == 1);
    accepted(reply[1] == 0);
}

void socksConnect(const Channel& channel, const Proxy& proxy, std::string_view host, int port) {
    socksAuth(channel, proxy);
    std::vector<uint8_t> request{5, 1, 0, 3, static_cast<uint8_t>(host.size())};
    request.insert(request.end(), host.begin(), host.end());
    request.push_back(static_cast<uint8_t>(port >> 8));
    request.push_back(static_cast<uint8_t>(port));
    channel.write(request);

    std::array<uint8_t, 4> reply;
    channel.read(reply);
    protocol(reply[0] == 5 && reply[1] <= 8 && reply[2] == 0);
    accepted(reply[1] == 0);
    // BND.ADDR belongs to the proxy. Consume it without changing the target.
    std::array<uint8_t, 255> bound;
    if (reply[3] == 3) {
        channel.read(std::span(bound).first(1));
        const size_t length = bound[0];
        channel.read(std::span(bound).first(length));
    } else {
        protocol(reply[3] == 1 || reply[3] == 4);
        channel.read(std::span(bound).first(reply[3] == 1 ? 4 : 16));
    }
    channel.read(std::span(bound).first(2));
}
} // namespace

Proxy::~Proxy() {
    eraseBytes(user);
    eraseBytes(password);
}

void establishProxy(const Proxy& proxy, int fd, std::string_view host, int port,
                    const std::function<void(short)>& wait) {
    const bool basic = proxy.kind == ProxyKind::Http;
    const size_t limit = basic ? 1024 : 255;
    if (fd < 0 || !wait || !validDestination(host) || port < 1 || port > 65535
            || (!basic && proxy.kind != ProxyKind::Socks5)
            || !validText(proxy.user, limit) || !validText(proxy.password, limit)
            || (basic && std::find(proxy.user.begin(), proxy.user.end(), ':') != proxy.user.end())
            || (!basic && proxy.user.empty() != proxy.password.empty())) {
        throw std::runtime_error("PROXY_CONFIG");
    }
    Channel channel{fd, wait};
    if (basic) httpConnect(channel, proxy, host, port);
    else socksConnect(channel, proxy, host, port);
    wait(0);
}
} // namespace yt
