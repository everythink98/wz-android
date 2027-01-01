#pragma once
#include "dial.hpp"
#include "protocol.hpp"
#include "proxy.hpp"
#include "tls.hpp"
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <functional>
#include <mutex>
#include <optional>
#include <thread>
#include <unordered_map>
#include <unistd.h>

namespace yt {
using Clock = std::chrono::steady_clock;

// One I/O owner writes until final headers or termination. The JNI reader
// observes only the frozen snapshot, through Work::readyForHeaders().
enum class Phase { queue, connect, proxy, tls, send, headers };
struct ExchangeTiming {
    explicit ExchangeTiming(Clock::time_point now) : since(now) { elapsed.fill(Clock::duration{-1}); }
    Phase phase=Phase::queue;
    int rounds=0;
    int64_t connection=-1, ordinal=-1, siblings=-1;
    int64_t initialRttUs=-1, finalRttUs=-1, retransmits=-1, unacked=-1;
    void enter(Phase next) noexcept;
    void submit(int fd, int64_t id, int64_t index, size_t active) noexcept;
    void stop(bool socketLive) noexcept;
    int64_t ms(Phase) const noexcept;
private:
    std::optional<Clock::time_point> since;
    std::array<Clock::duration,6> elapsed;
    int socket=-1;
    int64_t initialRetransmits=-1;
    void accumulate(Clock::time_point now) noexcept;
};

struct File {
    int fd;
    explicit File(int n=-1): fd(n) {}
    File(const File&) = delete;
    File& operator=(const File&) = delete;
    File(File&& other) noexcept : fd(std::exchange(other.fd,-1)) {}
    ~File() { reset(); }
    void reset(int next=-1) { int old=std::exchange(fd,next); if(old>=0) ::close(old); }
};
struct Plan {
    std::string host, scope;
    int port=0, capabilities=0;
    std::vector<Bytes> addresses;
    std::shared_ptr<const Proxy> proxy;
    Bytes config;
    bool fresh=false;
    bool operator==(const Plan&) const = default;
    bool sameRoute(const Plan& next) const;
    bool matchesHint(const Plan& partial) const;
};

// This single-consumer pipe decouples the Java caller from the connection
// owner. Only the owner touches protocol state, fds and receive buffers.
struct Work final : Exchange {
    // Published once under the engine guard. Only isolated direct requests
    // allocate this. The job outlives all of its dial attempts.
    struct OtherFamily {
        std::vector<Bytes> addresses;
        // ready publishes both fields. Only a successful DNS answer, including
        // valid NODATA, may complete a connection's reuse key.
        bool allowReuse=false, valid=false;
        std::atomic<bool> ready{false};
    };
    std::unique_ptr<OtherFamily> other;
    void beginResolution(Plan&);
    bool settle(Plan&) const;
    explicit Work(File input, File output, int timeoutMs, int idleMs);
    int64_t id=0;
    std::atomic<bool> canceled{false};
    File upload, response;
    const std::chrono::milliseconds idleTimeout;
    Clock::time_point until;
    bool sent=false, uploaded=false, waitUpload=false, complete=false;
    std::string failure;
    std::mutex lock;
    std::condition_variable notify;
    bool announced=false, terminal=false;
    int status=0;
    Headers fields;
    std::string protocol, ech;
    Bytes verifiedPeer;
    bool reused=false;
    std::optional<ExchangeTiming> timing;

    int readUpload(uint8_t*,size_t) noexcept override;
    bool uploadReady() const noexcept override;
    void markSent() noexcept override { sent=true; }
    void writeProgress() noexcept override;
    bool headers(int status, Headers fields) noexcept override;
    bool body(std::span<const uint8_t>) noexcept override;
    size_t buffered() const noexcept override { return queued; }
    size_t takeConsumed() noexcept override { return std::exchange(consumed,0); }
    void finish(const std::string& error) noexcept override;
    void drain();
    int remaining() const;
    void closePipes(const std::string& error);
    bool readyForHeaders() const { return announced || terminal; }
private:
    void progress() noexcept;
    std::deque<Bytes> blocks;
    size_t consumed=0, queued=0, first=0;
    int64_t provided=0;
    uint8_t recordLength[2]{};
    size_t lengthBytes=0, recordLeft=0;
};

using Task = std::shared_ptr<Work>;
class Engine;
class Worker {
public:
    Worker(Engine&, const Plan&);
    ~Worker();
    bool post(const Task&, const Plan* expected=nullptr);
    int idleSetupMs(const Plan&);
    void signal() const;
    void stop();
    void stopAndJoin();
    bool done() const { return ended.load(); }
    bool idle() const { return population.load()==0; }
private:
    // The I/O thread owns the plan. Published changes and pool readers share gate.
    Plan plan;
    int availableMs=0;
    // A request can outlive a suspend. Only the peer renews a live connection.
    std::optional<std::chrono::nanoseconds> lastPeerAt;
    int reuseRemainingMs() const;
    void peerProgress();
    void publish(const Work&, int setupMs);
    File wake;
    std::atomic<bool> stopping{false}, ended{false};
    std::atomic<size_t> population{0};
    std::mutex gate;
    bool accepting=true;
    size_t streamLimit=maxStreamsPerConnection;
    std::deque<Task> inbound;
    std::deque<Task> waiting;
    std::vector<Task> active;
    Engine& engine;
    std::thread thread;
    void collect();
    void distribute(size_t slots);
    void release(const Task&, const std::string& reason={});
    void run() noexcept;
    void process(JNIEnv* env);
};

class Engine {
    friend class Worker;
    static constexpr size_t maxWorkers=12;
    JavaVM* vm;
    jclass trust;
    std::mutex guard;
    std::condition_variable workersExited;
    size_t retiringBatches=0;
    bool closed=false;
    struct Registration { Task job; std::weak_ptr<Worker> worker; };
    std::unordered_map<int64_t,Registration> jobs;
    std::vector<std::shared_ptr<Worker>> pool;
public:
    const std::shared_ptr<const Proxy> proxy;
    Engine(JavaVM* vm, jclass trust, std::shared_ptr<const Proxy> route={})
        : vm(vm), trust(trust), proxy(std::move(route)) { pool.reserve(maxWorkers); }
    void begin(int64_t id, const Task& call);
    void submit(int64_t id,const Plan& plan);
    void finishAddresses(int64_t id, std::vector<Bytes> addresses, bool valid);
    int idleSetupMs(const Plan&);
    void forget(int64_t id);
    void cancel(int64_t id);
    void close(JNIEnv* env);
};
}
