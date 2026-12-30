#include "dial.hpp"
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <functional>
#include <stdexcept>
#include <utility>
#include <vector>

namespace yt {
namespace {
using Tick = std::chrono::nanoseconds;
using namespace std::chrono_literals;

Tick now() {
    timespec t{};
    if (clock_gettime(CLOCK_MONOTONIC, &t) < 0) throw std::runtime_error("CONNECT_FAILED");
    return std::chrono::seconds(t.tv_sec) + Tick(t.tv_nsec);
}

// Interleave the remaining addresses before trying a stalled TLS peer again.
std::vector<const Bytes*> interleave(const std::vector<Bytes>& addresses, const Bytes* defer) {
    if (addresses.empty()) throw std::runtime_error("INVALID_ADDRESS");
    for (const auto& address : addresses) {
        if (address.size() != 4 && address.size() != 16) throw std::runtime_error("INVALID_ADDRESS");
    }
    std::vector<const Bytes*> order;
    order.reserve(addresses.size());
    size_t first = addresses.front().size();
    size_t second = first == 4 ? 16 : 4;
    if (defer == &addresses.front()) std::swap(first, second);
    const Bytes* last = nullptr;
    auto appendNext = [&](auto& cursor, size_t width) {
        while (cursor != addresses.end()) {
            const auto candidate = cursor++;
            if (candidate->size() != width) continue;
            // Directly supplied lists can repeat an IP. Give each IP one slot and one budget.
            if (std::find(addresses.begin(), candidate, *candidate) != candidate) continue;
            if (&*candidate == defer) {
                last = &*candidate;
                continue;
            }
            order.push_back(&*candidate);
            return;
        }
    };
    auto a = addresses.begin(), b = a;
    while (a != addresses.end() || b != addresses.end()) {
        appendNext(a, first);
        appendNext(b, second);
    }
    if (last) order.push_back(last);
    return order;
}

// Insert only into the untried suffix. Pointers retained by sockets and
// a stalled-handshake retry point to the batches, never into this order.
void mergeFamily(std::vector<const Bytes*>& order, size_t next,
                 const std::vector<Bytes>& batch, const Bytes* defer) {
    if (batch.empty()) return;
    const auto extra = interleave(batch, defer);
    size_t slot = next == 0 && order.front() != defer ? 1 : next;
    for (const auto* ip : extra) {
        if (std::any_of(order.begin(), order.end(), [&](auto p){ return *p == *ip; })) continue;
        auto end = order.size();
        if (order.back() == defer && end > next) --end;
        const auto index = ip == defer ? order.size() : std::min(slot, end);
        order.insert(order.begin() + index, ip);
        slot = index + 2;
    }
}

int startConnect(int fd, const Bytes& address, uint16_t port) {
    if (address.size() == 4) {
        sockaddr_in peer{};
        peer.sin_family = AF_INET;
        peer.sin_port = htons(port);
        std::memcpy(&peer.sin_addr, address.data(), sizeof(peer.sin_addr));
        return connect(fd, reinterpret_cast<const sockaddr*>(&peer), sizeof(peer));
    }
    sockaddr_in6 peer{};
    peer.sin6_family = AF_INET6;
    peer.sin6_port = htons(port);
    std::memcpy(&peer.sin6_addr, address.data(), sizeof(peer.sin6_addr));
    return connect(fd, reinterpret_cast<const sockaddr*>(&peer), sizeof(peer));
}

struct Attempt {
    int fd = -1;
    const Bytes* address = nullptr;
    Tick expires{};
    Attempt() = default;
    Attempt(const Attempt&) = delete;
    Attempt& operator=(const Attempt&) = delete;
    ~Attempt() { reset(); }
    DialResult take() { return {std::exchange(fd, -1), address}; }
    void reset() { if (fd >= 0) close(std::exchange(fd, -1)); }
};

void consumeWake(int fd) {
    uint64_t count;
    ssize_t n;
    do {
        n = read(fd, &count, sizeof(count));
    } while (n < 0 && errno == EINTR);
    if (n != sizeof(count) && !(n < 0 && errno == EAGAIN)) throw std::runtime_error("CONNECT_FAILED");
}
}  // namespace

DialResult dial(const std::vector<Bytes>& addresses, int port, int wakeFd,
                const std::function<int()>& remaining, const Bytes* defer, const AddressUpdate& update) {
    if (port < 1 || port > 65535) throw std::runtime_error("INVALID_PORT");
    auto order = interleave(addresses, defer);
    bool waiting = static_cast<bool>(update);
    size_t next = 0;
    Tick launchAt{};
    std::array<Attempt, 2> attempts;
    for (;;) {
        const auto left = std::chrono::milliseconds(remaining());
        if (waiting) {
            if (const auto* batch = update()) {
                mergeFamily(order, next, *batch, defer);
                waiting = false;
            }
        }
        const auto start = now();
        auto until = start + left;
        Attempt* vacant = nullptr;
        for (auto& attempt : attempts) {
            if (attempt.fd >= 0 && attempt.expires <= start) {
                attempt.reset();
                launchAt = start;
            }
            if (attempt.fd >= 0) until = std::min(until, attempt.expires);
            else if (!vacant) vacant = &attempt;
        }
        if (vacant && next < order.size()) {
            if (start >= launchAt) {
                vacant->address = order[next++];
                const auto& address = *vacant->address;
                const int family = address.size() == 4 ? AF_INET : AF_INET6;
                vacant->fd = socket(family, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, IPPROTO_TCP);
                if (vacant->fd < 0) continue;
                vacant->expires = start + 4s;
                if (startConnect(vacant->fd, address, static_cast<uint16_t>(port)) == 0) {
                    remaining();
                    if (now() < vacant->expires) return vacant->take();
                    vacant->reset();
                } else if (errno == EINPROGRESS || errno == EINTR) {
                    launchAt = start + 250ms;
                } else {
                    vacant->reset();
                }
                continue;
            }
            until = std::min(until, launchAt);
        }
        if (!waiting && attempts[0].fd < 0 && attempts[1].fd < 0) throw std::runtime_error("CONNECT_FAILED");

        pollfd events[] = {{wakeFd, POLLIN, 0}, {attempts[0].fd, POLLOUT, 0}, {attempts[1].fd, POLLOUT, 0}};
        const auto ms = std::chrono::ceil<std::chrono::milliseconds>(until - start).count();
        if (poll(events, 3, static_cast<int>(ms)) < 0) {
            if (errno == EINTR) continue;
            throw std::runtime_error("CONNECT_FAILED");
        }
        if (events[0].revents & POLLIN) consumeWake(wakeFd);
        remaining();  // Cancellation or the total deadline wins over simultaneous TCP completion.
        if (events[0].revents & (POLLERR | POLLHUP | POLLNVAL)) throw std::runtime_error("CONNECT_FAILED");
        const auto ready = now();
        for (size_t i = 0; i < attempts.size(); ++i) {
            auto& attempt = attempts[i];
            const short flags = events[i + 1].revents;
            if (!flags) continue;
            int error = 0;
            socklen_t size = sizeof(error);
            if (ready < attempt.expires && (flags & POLLOUT) && !(flags & (POLLERR | POLLHUP | POLLNVAL)) &&
                getsockopt(attempt.fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0 && error == 0) {
                return attempt.take();
            }
            attempt.reset();
            launchAt = ready;  // A hard failure frees this slot immediately.
        }
    }
}
}  // namespace yt
