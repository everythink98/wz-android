#include "../../core/dial.hpp"
#include <algorithm>
#include <array>
#include <cstdlib>
#include <cerrno>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <functional>
#include <stdexcept>
#include <string_view>
#include <utility>
#include <vector>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
using ssize_t = std::ptrdiff_t;
constexpr int SOCK_NONBLOCK = 0x800, SOCK_CLOEXEC = 0x80000, CLOCK_MONOTONIC = 1;
// Android uses signed descriptors, including -1 for ignored poll slots.
namespace sim { struct pollfd { int fd; short events, revents; }; }
namespace yt { using sim::pollfd; }
#else
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#endif

#define CHECK(condition) do { \
    if (!(condition)) { \
        std::fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #condition); \
        std::exit(1); \
    } \
} while (false)

namespace sim {
using yt::Bytes;
constexpr int wakeFd = 50, port = 8443, never = 100000;
enum Result { success, refused, noSocket, hangup, optionError };
struct Step {
    Bytes address;
    int launch, delay;
    Result result = success;
    int closed = -1;
};

struct Script {
    std::vector<Step> steps;
    int ms = 0, issued = 0, active = 0;
    int deadline = never, wake = never, interrupt = never, reads = 0;
    bool cancel = false, pollError = false;
} script;

int clock(int id, timespec* t) {
    CHECK(id == CLOCK_MONOTONIC);
    t->tv_sec = script.ms / 1000;
    t->tv_nsec = (script.ms % 1000) * 1000000;
    return 0;
}

int remaining() {
    if (script.cancel && script.reads > 0) throw std::runtime_error("CANCELED");
    if (script.ms >= script.deadline) throw std::runtime_error("TIMEOUT");
    return script.deadline - script.ms;
}

int open(int family, int flags, int protocol) {
    int fd = script.issued++;
    const auto& step = script.steps.at(fd);
    CHECK(script.ms == step.launch);
    CHECK(family == (step.address.size() == 4 ? AF_INET : AF_INET6));
    CHECK(flags == (SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC) && protocol == IPPROTO_TCP);
    if (step.result == noSocket) { errno = EAFNOSUPPORT; return -1; }
    ++script.active;
    CHECK(script.active <= 2);
    return fd; // First fd is deliberately 0.
}

int connectTo(int fd, const sockaddr* addr, socklen_t length) {
    const auto& step = script.steps.at(fd);
    if (step.address.size() == 4) {
        const auto* peer = reinterpret_cast<const sockaddr_in*>(addr);
        CHECK(length == sizeof(*peer) && peer->sin_family == AF_INET && ntohs(peer->sin_port) == port);
        CHECK(std::memcmp(step.address.data(), &peer->sin_addr, 4) == 0);
    } else {
        const auto* peer = reinterpret_cast<const sockaddr_in6*>(addr);
        CHECK(length == sizeof(*peer) && peer->sin6_family == AF_INET6 && ntohs(peer->sin6_port) == port);
        CHECK(std::memcmp(step.address.data(), &peer->sin6_addr, 16) == 0);
    }
    if (step.delay == 0 && step.result == success) return 0;
    errno = step.delay == 0 ? ECONNREFUSED : EINPROGRESS;
    return -1;
}

int release(int fd) {
    auto& step = script.steps.at(fd);
    CHECK(step.closed == -1 && step.result != noSocket);
    step.closed = script.ms;
    --script.active;
    return 0;
}

int wait(pollfd* fds, size_t count, int timeout) {
    CHECK(count == 3 && timeout > 0 && fds[0].fd == wakeFd && fds[0].events == POLLIN);
    if (script.pollError) { errno = EINVAL; return -1; }
    int end = std::min(script.ms + timeout, script.wake);
    auto completion = [](int fd) {
        const auto& step = script.steps.at(fd);
        CHECK(step.closed == -1);
        return step.launch + step.delay;
    };
    for (size_t i = 1; i < count; ++i) {
        if (fds[i].fd < 0) continue;
        CHECK(fds[i].events == POLLOUT);
        end = std::min(end, completion(fds[i].fd));
    }
    if (script.interrupt <= end) {
        script.ms = std::exchange(script.interrupt, never);
        errno = EINTR;
        return -1;
    }
    script.ms = end;
    int ready = 0;
    if (script.wake == end) { fds[0].revents = POLLIN; ++ready; }
    for (size_t i = 1; i < count; ++i) {
        const auto fd = fds[i].fd;
        if (fd < 0 || completion(fd) != end) continue;
        fds[i].revents = script.steps.at(fd).result == hangup ? POLLHUP : POLLOUT;
        ++ready;
    }
    return ready;
}

int option(int fd, int level, int name, int* error, socklen_t* length) {
    CHECK(level == SOL_SOCKET && name == SO_ERROR && *length == sizeof(int));
    auto result = script.steps.at(fd).result;
    if (result == optionError) { errno = EINVAL; return -1; }
    *error = result == refused ? ECONNREFUSED : 0;
    return 0;
}

ssize_t consume(int fd, uint64_t* count, size_t bytes) {
    CHECK(fd == wakeFd && script.ms == script.wake && bytes == sizeof(uint64_t));
    ++script.reads;
    script.wake = never;
    *count = 3;
    return sizeof(uint64_t);
}
}  // namespace sim

// Compile the real dial loop with deterministic OS calls. No kernel socket is created.
#define clock_gettime sim::clock
#define socket sim::open
#define connect sim::connectTo
#define poll sim::wait
#define getsockopt sim::option
#define read sim::consume
#define close sim::release
#include "../../core/dial.cpp"
#undef clock_gettime
#undef socket
#undef connect
#undef poll
#undef getsockopt
#undef read
#undef close

namespace sim {
int passed = 0;

void completed() {
    CHECK(script.active == 0 && static_cast<size_t>(script.issued) == script.steps.size());
    ++passed;
}

const Bytes* successCase(const std::vector<Bytes>& input, int winner, const Bytes* defer = nullptr) {
    const auto result = yt::dial(input, port, wakeFd, remaining, defer);
    CHECK(result.fd == winner && script.active == 1);
    const auto& address = script.steps.at(winner).address;
    const auto expected = std::find(input.begin(), input.end(), address);
    CHECK(expected != input.end() && result.address == &*expected);
    release(result.fd);
    completed();
    return result.address;
}

void failure(const std::vector<Bytes>& input, std::string_view cause, int target = port) {
    try {
        yt::dial(input, target, wakeFd, remaining);
        CHECK(false);
    } catch (const std::runtime_error& error) {
        CHECK(cause == error.what());
    }
    completed();
}

void ordinary() {
    const Bytes a{127,0,0,1}, b{127,0,0,2}, c{127,0,0,3};
    Bytes x(16), y(16);
    x.back() = 1;
    y.back() = 2;

    script = {{{x,0,never}, {a,250,15,refused}, {y,265,0,noSocket}, {b,265,8}}};
    script.interrupt = 100;
    script.wake = 200;
    successCase({x,y,a,b}, 3);
    CHECK(script.reads == 1 && script.steps[0].closed == 273 && script.steps[1].closed == 265);

    script = {{{a,0,0,refused}, {x,0,5,hangup}, {b,5,2,optionError}, {y,7,0}}};
    successCase({a,b,x,y}, 3);

    script = {{{a,0,10}}};
    successCase({a,x}, 0);

    script = {{{a,0,never}, {b,250,never}, {c,4000,never}}};
    failure({a,b,c}, "CONNECT_FAILED");
    CHECK(script.steps[0].closed == 4000 && script.steps[1].closed == 4250 && script.ms == 8000);

    script = {{{a,0,4000}, {x,250,never}, {b,4000,never}, {y,4250,never}}};
    failure({a,a,b,x,y,x}, "CONNECT_FAILED");
    CHECK(script.ms == 8250);

    script = {{{a,0,260}, {x,250,10}}};
    script.wake = 260;
    script.cancel = true;
    failure({a,x}, "CANCELED");
    CHECK(script.reads == 1 && script.ms == 260);

    script = {{{a,0,never}, {x,250,15}}};
    script.deadline = 265;
    failure({a,x,b}, "TIMEOUT");
    CHECK(script.ms == 265);

    script = {{{a,0,never}}};
    script.deadline = 70;
    failure({a,b}, "TIMEOUT");
    CHECK(script.ms == 70);

    script = {{{a,0,never}}};
    script.pollError = true;
    failure({a}, "CONNECT_FAILED");

    script = {};
    failure({}, "INVALID_ADDRESS");
    failure({a,Bytes(5)}, "INVALID_ADDRESS");
    failure({a}, "INVALID_PORT", 0);
    failure({a}, "INVALID_PORT", 65536);
}

void delayedFamily() {
    const std::vector<Bytes> primary{Bytes(16, 3)};
    const std::vector<Bytes> late{{93,90,80,2}};
    auto update = [&]() { return script.reads ? &late : nullptr; };
    auto race = [&](int arrival, int start) {
        script.wake = arrival;
        auto result = yt::dial(primary, port, wakeFd, remaining, nullptr, update);
        CHECK(result.address == &late.front() && script.ms == start + 15);
        release(result.fd);
        completed();
    };
    script = {{{primary.front(),0,never}, {late.front(),250,15}}};
    race(50, 250);
    script = {{{primary.front(),0,never}, {late.front(),600,15}}};
    race(600, 600);
    script = {{{primary.front(),0,0,refused}, {late.front(),610,15}}};
    race(610, 610);
    script = {{{primary.front(),0,0,refused}}};
    script.wake = 100;
    const std::vector<Bytes> empty;
    try {
        yt::dial(primary, port, wakeFd, remaining, nullptr, [&](){ return script.reads ? &empty : nullptr; });
        CHECK(false);
    } catch (const std::runtime_error& e) {
        CHECK(std::string_view(e.what()) == "CONNECT_FAILED" && script.ms == 100);
    }
    completed();
    script = {{{primary.front(),0,never}}};
    script.wake = 70;
    script.cancel = true;
    try {
        yt::dial(primary, port, wakeFd, remaining, nullptr, update);
        CHECK(false);
    } catch (const std::runtime_error& e) {
        CHECK(std::string_view(e.what()) == "CANCELED" && script.ms == 70);
    }
    completed();
    // Neither an exhausted first batch nor an outstanding socket may
    // move the caller's deadline to the arrival of the second batch.
    for (bool blocked : {false, true}) {
        script = {{{primary.front(),0,blocked ? never : 0,blocked ? success : refused}}};
        script.deadline = 80;
        script.wake = 81;
        try {
            yt::dial(primary, port, wakeFd, remaining, nullptr, update);
            CHECK(false);
        } catch (const std::runtime_error& e) {
            CHECK(std::string_view(e.what()) == "TIMEOUT");
            CHECK(script.ms == 80 && script.reads == 0);
        }
        completed();
    }
    // The first successful address belongs to the later batch. A TLS
    // retry defers it without holding a pointer into a temporary vector.
    script = {{{primary.front(),0,20}}};
    auto result = yt::dial(primary, port, wakeFd, remaining, &late.front(), [&](){ return &late; });
    CHECK(result.address == &primary.front());
    release(result.fd);
    completed();
}

void retry() {
    const Bytes a{127,0,0,1}, b{127,0,0,2};
    Bytes x(16), y(16);
    x.back() = 1;
    y.back() = 2;

    // A synchronous winner is deferred on exactly one retry, including duplicates.
    const std::vector<Bytes> sameFamily{a,a,b};
    script = {{{a,0,0}}};
    const auto first = successCase(sameFamily, 0);
    script = {{{b,0,5}}};
    successCase(sameFamily, 0, first);
    script = {{{a,0,0}}};
    successCase(sameFamily, 0);

    // The second socket can win asynchronously. Defer that peer, not the first input.
    const std::vector<Bytes> dual{a,b,x,y,x};
    script = {{{a,0,never}, {x,250,3}}};
    const auto second = successCase(dual, 1);
    script = {{{a,0,0,refused}, {y,0,2,refused}, {b,2,0,refused}, {x,2,4}}};
    successCase(dual, 3, second);

    // Retain the staggered race with the other family leading after the first peer stalls.
    script = {{{x,0,never}, {b,250,3,refused}, {y,253,8}}};
    successCase(dual, 2, &dual.front());

    const std::vector<Bytes> single{a};
    script = {{{a,0,1}}};
    successCase(single, 0, &single.front());
    const std::vector<Bytes> duplicates{a,a};
    script = {{{a,0,2}}};
    successCase(duplicates, 0, &duplicates.front());
}
}  // namespace sim

int main(int argc, char** argv) {
    CHECK(argc == 2);
    const std::string_view suite = argv[1];
    if (suite == "ordinary") { sim::ordinary(); sim::delayedFamily(); }
    else if (suite == "retry") sim::retry();
    else return 2;
    std::printf("dial %s: %d offline cases passed\n", argv[1], sim::passed);
}
