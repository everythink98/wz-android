#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <climits>
#include <cstdio>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <deque>
#include <fcntl.h>
#include <future>
#include <memory>
#include <signal.h>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unistd.h>

#include "../../core/webview_capabilities.hpp"

#define CHECK(expr) do { if (!(expr)) { \
    std::fprintf(stderr, "session check failed at %d ms, line %d: %s\n", sim::ms, __LINE__, #expr); \
    std::exit(1); \
} } while (false)

namespace sim {
using namespace std::chrono_literals;
int ms = 0;
std::atomic<int> elapsedAwake{};
struct Timer : std::chrono::steady_clock {
    static time_point now() noexcept { return time_point{} + (ms+elapsedAwake.load()) * 1ms; }
};
std::string input;
int writable = INT_MAX;
int emptyReads = 0;
std::atomic<bool> drainBlocked{};
bool brokenPipe = false;
bool producerClosed = false;

enum class Scenario { updated, disabled, repeat, certificate, protocol, timeout, pool, release, disconnected, resume };
Scenario scenario;
int attempts=0;
std::atomic<int> asleepMs{};
std::atomic<bool> silent{};
bool multiplexed=false;
bool closeAfterReply=false;
std::promise<void> parked;
std::atomic<int> sent{};

#ifndef CLOCK_BOOTTIME
constexpr int CLOCK_BOOTTIME=7;
#endif
int bootClock(int clock, timespec* result) {
    CHECK(clock==CLOCK_BOOTTIME);
    const int elapsed=ms+elapsedAwake.load()+asleepMs.load();
    result->tv_sec=elapsed/1000;
    result->tv_nsec=elapsed%1000*1000000;
    return 0;
}

// In the pool test each worker owns one simulated eventfd. Hold the first
// exiting worker in the JVM until the test releases it.
constexpr int firstWake=100, poolSize=12;
int workers=0;
std::array<std::atomic<bool>,poolSize+1> wake{};
std::atomic<int> exiting{}, detached{};
std::promise<void> blocked, resume, othersDetached;
int deletedAt=-1;
std::promise<void> pipeBlocked;
std::atomic<bool> readable{};
size_t delivered=0;
} // namespace sim

// Use the real protocol, exchange, clock checks and TLS flush loop. Only
// the platform operations are substituted. No socket or VM is created.
struct SSL { int socket=0, reads=0; std::deque<uint8_t> streams; };
namespace bssl { template<class T> using UniquePtr = std::unique_ptr<T>; }
void SSL_get0_peer_application_settings(SSL*, const uint8_t**, size_t*) {}
void ERR_clear_error() {}
int SSL_write(SSL* ssl, const uint8_t* data, int count) {
    if(sim::scenario==sim::Scenario::resume && count>=9 && data[3]==1) {
        ++sim::sent;
        ssl->streams.push_back(data[8]);
    }
    if (!sim::writable) return -1;
    count=std::min(count,sim::writable);
    sim::writable-=count;
    return count;
}
int SSL_read(SSL* ssl, uint8_t* out, int capacity) {
    if(sim::scenario==sim::Scenario::resume) {
        if(sim::closeAfterReply && ssl->reads) return 0;
        if(ssl->streams.empty() || (ssl->socket==21 && (sim::silent || sim::asleepMs>=20000))) return -1;
        // A response may finish on the wire long before the local pipe drains.
        if(sim::drainBlocked) {
            CHECK(ssl->reads && capacity>=20);
            auto stream=ssl->streams.front();
            ssl->streams.pop_front();
            const uint8_t data[]={0,0,1,1,4,0,0,0,stream,0x88, 0,0,1,0,1,0,0,0,stream,'x'};
            std::memcpy(out,data,sizeof(data));
            return sizeof(data);
        }
        // SETTINGS once per connection, then an empty 200 for each submitted stream.
        const uint8_t reply[]={0,0,0,4,0,0,0,0,0, 0,0,1,1,5,0,0,0,ssl->streams.front(),0x88};
        const int offset=ssl->reads++ ? 9 : 0;
        CHECK(capacity>=int(sizeof(reply)));
        std::memcpy(out,reply+offset,sizeof(reply)-offset);
        ssl->streams.pop_front();
        return int(sizeof(reply))-offset;
    }
    CHECK(sim::scenario==sim::Scenario::disconnected);
    if(ssl->reads++) return ssl->socket==21 ? 0 : -1;
    // SETTINGS, :status 200, then END_STREAM with 4 KiB still in the pipe.
    const uint8_t response[]={0,0,0,4,0,0,0,0,0, 0,0,1,1,4,0,0,0,1,0x88, 0,16,0,0,1,0,0,0,1};
    CHECK(capacity>=int(sizeof(response)+4096));
    std::memcpy(out,response,sizeof(response));
    std::memset(out+sizeof(response),0,4096);
    return sizeof(response)+4096;
}
enum { SSL_ERROR_WANT_WRITE = 3, SSL_ERROR_WANT_READ = 2, SSL_ERROR_ZERO_RETURN = 6 };
int SSL_get_error(SSL*, int result) {
    if(sim::scenario==sim::Scenario::resume || sim::scenario==sim::Scenario::disconnected)
        return result==0 ? SSL_ERROR_ZERO_RETURN : SSL_ERROR_WANT_READ;
    return SSL_ERROR_WANT_WRITE;
}
using jclass = void*;
struct JNIEnv { void DeleteGlobalRef(jclass) { sim::deletedAt=sim::detached.load(); } };
struct JavaVM {
    int AttachCurrentThreadAsDaemon(JNIEnv**, void*) { return 0; }
    void DetachCurrentThread() {
        if(sim::closeAfterReply) sim::parked.set_value();
        if(sim::scenario!=sim::Scenario::pool) return;
        if(++sim::exiting==1) {
            sim::blocked.set_value();
            sim::resume.get_future().wait();
        }
        if(++sim::detached==sim::poolSize) sim::othersDetached.set_value();
    }
};
constexpr int JNI_OK = 0;
int closeTestFd(int);
#define close closeTestFd
#include "../../core/session.hpp"

// The pool must not evict the worker while either request pipe is closing.
namespace sim { const yt::Worker* releasing=nullptr; }
int closeTestFd(int fd) {
    if(sim::releasing && (fd==10 || fd==11)) CHECK(!sim::releasing->idle());
    return 0;
}

namespace yt {
#ifdef _WIN32
using ssize_t = std::ptrdiff_t;
constexpr int F_GETFL=1, F_SETFL=2, O_NONBLOCK=4, SIGPIPE=13, SIG_BLOCK=1;
using sigset_t = int;
void sigemptyset(sigset_t*) {}
void sigaddset(sigset_t*, int) {}
void pthread_sigmask(int, sigset_t*, void*) {}
#endif
struct pollfd { int fd; short events, revents; };
constexpr short POLLIN=1, POLLOUT=4;
constexpr int EFD_CLOEXEC=1, EFD_NONBLOCK=2;
int eventfd(int, int) {
    CHECK(sim::workers<static_cast<int>(sim::wake.size()));
    return sim::firstWake+sim::workers++;
}
int poll(pollfd* fds, size_t n, int timeout) {
    if(timeout==0 && n==1 && (fds[0].fd==10 || fds[0].fd==12)) {
        fds[0].revents=fds[0].fd==10 && (!sim::input.empty() || sim::producerClosed) ? POLLIN : 0;
        return fds[0].revents ? 1 : 0;
    }
    if(sim::scenario==sim::Scenario::resume) {
        if(sim::closeAfterReply && sim::sent) {
            // A peer that closed after a completed request cannot keep its worker alive.
            sim::asleepMs+=timeout;
            CHECK(sim::asleepMs<=20000);
            return 0;
        }
        static std::once_flag idle;
        if(sim::sent==(sim::multiplexed ? 4 : 2) && n>=2)
            std::call_once(idle,[]{sim::parked.set_value();});
    } else if(sim::scenario==sim::Scenario::disconnected) {
        static std::once_flag firstPoll;
        if(n==2 && fds[1].fd==11) std::call_once(firstPoll,[]{sim::pipeBlocked.set_value();});
    } else if(n==2) {
        sim::ms+=timeout; // No TLS response before the poll deadline.
        return 0;
    } else CHECK(n==1);
    auto& event=sim::wake.at(fds[0].fd-sim::firstWake);
    while(!event.exchange(false)) event.wait(false);
    fds[0].revents=POLLIN;
    return 1;
}
int fcntl(int, int, int=0) { return 0; }
ssize_t read(int fd, void* dest, size_t size) {
    if(fd>=sim::firstWake) return static_cast<ssize_t>(size);
    if(fd==10 && sim::producerClosed && sim::input.empty()) return 0;
    if (fd!=10 || sim::input.empty()) {
        if(fd==10) ++sim::emptyReads;
        errno=EAGAIN;
        return -1;
    }
    const size_t count=std::min(size, sim::input.size());
    std::memcpy(dest, sim::input.data(), count);
    sim::input.erase(0, count);
    return static_cast<ssize_t>(count);
}
ssize_t write(int fd, const void*, size_t size) {
    if(fd>=sim::firstWake) {
        auto& event=sim::wake.at(fd-sim::firstWake);
        event=true;
        event.notify_one();
    }
    if(sim::scenario==sim::Scenario::disconnected && fd==11) {
        if(!sim::readable) { errno=EAGAIN; return -1; }
        sim::delivered+=size;
    }
    if (sim::brokenPipe) { errno=EPIPE; return -1; }
    if (sim::drainBlocked) { errno=EAGAIN; return -1; }
    return static_cast<ssize_t>(size);
}
DialResult dial(const std::vector<Bytes>& addresses, int, int, const std::function<int()>&, const Bytes* defer,
                const AddressUpdate&) {
    if(sim::scenario==sim::Scenario::pool || sim::scenario==sim::Scenario::release) throw std::runtime_error("DIAL");
    if(sim::scenario==sim::Scenario::disconnected || sim::scenario==sim::Scenario::resume)
        return {20+(++sim::attempts),&addresses.front()};
    ++sim::attempts;
    CHECK(addresses.size()==2 && sim::attempts<=3);
    CHECK(defer==(sim::attempts==2 ? &addresses.front() : nullptr));
    return {20+sim::attempts, &addresses[defer ? 1 : 0]};
}
void establishProxy(const Proxy&, int, std::string_view, int, const std::function<void(short)>&) { std::abort(); }
TlsResult handshake(JNIEnv*,jclass,int socket,const std::string&,const Bytes& config,int,const std::function<void(short)>& wait) {
    if(sim::scenario==sim::Scenario::resume && sim::attempts==1 && !sim::multiplexed) ++sim::ms;
    if(sim::scenario==sim::Scenario::disconnected || sim::scenario==sim::Scenario::resume)
        return {std::make_unique<SSL>(SSL{socket}),"h2",false,false,{}};
    const Bytes retry=sim::scenario==sim::Scenario::disabled ? Bytes{} : Bytes{2};
    CHECK(config==(sim::attempts==3 ? retry : Bytes{1}));
    if(sim::attempts==1 || (sim::attempts==3 && sim::scenario==sim::Scenario::timeout)) {
        wait(POLLIN);
        std::abort();
    }
    if(sim::scenario==sim::Scenario::certificate) throw std::runtime_error("TLS_CERTIFICATE");
    if(sim::scenario==sim::Scenario::protocol) throw std::runtime_error("TLS_HANDSHAKE");
    if(sim::attempts==2 || sim::scenario==sim::Scenario::repeat) return {nullptr, {}, false, true, retry};
    return {std::make_unique<SSL>(), "h2", !config.empty(), false, {}};
}
#ifndef YT_TEST_H1
std::unique_ptr<Protocol> makeH1() { std::abort(); }
#endif
} // namespace yt

#define Clock sim::Timer
#define clock_gettime sim::bootClock
#ifndef CLOCK_BOOTTIME
using sim::CLOCK_BOOTTIME;
#endif
#include "../../core/exchange.cpp"
#include "../../core/session.cpp"
#undef clock_gettime
#undef Clock

namespace {
using namespace yt;

// The four-byte extension header is part of the wire length. Even a gap
// smaller than that header must leave one byte in the extension body.
static_assert(webview::clientHelloPadding(255) == 0);
static_assert(webview::clientHelloPadding(256) == 252);
static_assert(webview::clientHelloPadding(507) == 1);
static_assert(webview::clientHelloPadding(508) == 1);
static_assert(webview::clientHelloPadding(509) == 1);
static_assert(webview::clientHelloPadding(510) == 1);
static_assert(webview::clientHelloPadding(511) == 1);
static_assert(webview::clientHelloPadding(512) == 0);
static_assert(webview::paddingObservation(512, 12, 0) == webview::kClientHelloPadding);
static_assert(webview::paddingObservation(516, 5, 0) == webview::kClientHelloPadding);
static_assert(webview::paddingObservation(511, 0, 100) == 0);
static_assert(webview::paddingObservation(512, 0, 100) == webview::kNeedsPaddingSample);
static_assert(webview::paddingObservation(612, 0, 100) == 0);
static_assert(webview::paddingObservation(511, 12, 0) == -1);
static_assert(webview::paddingObservation(517, 5, 0) == -1);
static_assert(!webview::isKnown(webview::kNeedsPaddingSample));
using sim::ms;

struct Transfer : Session {
    explicit Transfer(bool h1=false) {
        ms=0;
        sim::writable=INT_MAX;
        sim::input.clear();
        sim::drainBlocked=false;
        sim::producerClosed=false;
        sim::brokenPipe=false;
        http=h1 ? makeH1() : makeH2();
    }
};

Task request(int64_t length, int budget=100, int idle=100, int inputFd=10) {
    auto job=std::make_shared<Work>(File(length == -1 ? -1 : inputFd), File(11), budget, idle);
    job->method=length == -1 ? "GET" : "POST";
    job->authority="localhost";
    job->path="/upload";
    job->length=length;
    return job;
}

bool expired(const Task& job) {
    try { job->remaining(); return false; }
    catch(const std::runtime_error& e) { return std::string_view(e.what()) == "TIMEOUT"; }
}

void sustainedUpload(bool h1) {
    Transfer s(h1);
    auto job=request(4);
    s.http->submit(job);
    s.flush();
    for (int i=1; i<=4; ++i) {
        ms=40*i;
        CHECK(!expired(job));
        sim::input="x";
        s.http->pump();
        CHECK(s.flush() && sim::input.empty());
    }
    ms=259;
    CHECK(job->remaining() == 1);
    ms=260;
    CHECK(expired(job));
}

void stalledWrite(bool h1) {
    Transfer s(h1);
    auto job=request(4,100,30);
    ms=80;
    CHECK(job->remaining() == 20);
    s.http->submit(job);
    sim::writable=0;
    CHECK(!s.flush());
    ms=95;
    CHECK(job->remaining() == 5);
    sim::writable=INT_MAX;
    CHECK(s.flush() && job->remaining() == 30);
    ms=110;
    sim::input="abcd";
    sim::writable=0;
    s.http->pump();
    CHECK(!s.flush() && s.writing() && sim::input.empty());
    CHECK(job->remaining() == 15);
    ms=120;
    sim::writable=1;
    CHECK(s.flush() && s.writing() && job->remaining() == 30);
    ms=149;
    CHECK(!s.flush() && job->remaining() == 1);
    ms=150;
    CHECK(expired(job));
}

void earlyResponse(bool h1, bool streaming, bool blocked, bool reject) {
    Transfer s(h1);
    auto job=request(streaming ? unknownLength : 4);
    s.http->submit(job);
    CHECK(s.flush() && job->waitUpload);
    if(!h1) {
        const uint8_t settings[]={0,0,0,4,0,0,0,0,0};
        s.http->receive(settings);
        CHECK(s.flush());
    }
    if(streaming) {
        sim::input.assign("\0\4abcd",6);
        s.http->pump();
        CHECK(s.flush());
        sim::input.assign("\0\0",2);
    } else sim::input="abcd";
    // Either a blocked DATA write or a partial write of the end marker.
    sim::writable=streaming ? 1 : 0;
    s.http->pump();
    s.flush();
    CHECK(s.writing() && sim::input.empty());
    if(!blocked) {
        sim::writable=INT_MAX;
        CHECK(s.flush() && !s.writing());
    }
    if(h1) {
        std::string reply=reject ? "HTTP/1.1 413 Refused" : "HTTP/1.1 200 OK";
        reply+="\r\nContent-Length: 0\r\n\r\n";
        s.http->receive({reinterpret_cast<const uint8_t*>(reply.data()),reply.size()});
    } else if(reject) {
        const uint8_t reply[]={0,0,5,1,5,0,0,0,1,0x08,0x03,'4','1','3'};
        s.http->receive(reply);
    } else {
        const uint8_t reply[]={0,0,1,1,5,0,0,0,1,0x88};
        s.http->receive(reply);
    }
    CHECK(job->complete);
    if(blocked && !reject) {
        CHECK(job->failure==(h1?"H1_UPLOAD_INCOMPLETE":"H2_UPLOAD_INCOMPLETE"));
    } else CHECK(job->announced && job->status==(reject?413:200) && job->failure.empty());
}

void concurrentDownload() {
    Transfer s;
    auto upload=request(4), download=request(-1);
    s.http->submit(upload);
    s.http->submit(download);
    CHECK(s.flush() && upload->waitUpload);
    const uint8_t headers[]={0,0,0,4,0,0,0,0,0, 0,0,1,1,4,0,0,0,3,0x88};
    s.http->receive(headers);
    const int before=sim::emptyReads;
    const std::array<uint8_t,9+4096> part={0,16,0,0,0,0,0,0,3};
    for(int i=0;i<64;i++){
        s.http->receive(part);
        CHECK(download->buffered()==4096);
        download->drain();
        s.http->pump();
        s.flush();
    }
    CHECK(sim::emptyReads==before);
    sim::input="abcd";
    s.http->pump();
    CHECK(s.flush() && upload->uploaded && !download->complete);
}

void unknownLengthUpload(bool h1) {
    Transfer s(h1);
    auto job=request(unknownLength);
    s.http->submit(job);
    s.flush();
    ms=80;
    sim::input.assign("\0\1X",3);
    s.http->pump();
    CHECK(s.flush() && job->remaining() == 100 && !job->uploaded);
    ms=120;
    sim::input.assign("\0\0",2);
    s.http->pump();
    CHECK(s.flush() && job->remaining() == 100 && job->uploaded);
    ms=220;
    CHECK(expired(job));
}

void idleProducer(bool h1) {
    Transfer s(h1);
    auto job=request(3,100,30);
    s.http->submit(job);
    CHECK(s.flush() && job->waitUpload);
    for(ms=1; ms<30; ++ms) {
        s.http->pump();
        CHECK(!s.flush());
        CHECK(job->remaining() == 30-ms);
    }
    CHECK(expired(job));
}

void interruptedUpload(bool h1) {
    // Lose the producer between length bytes, in a record, or before
    // the declared fixed length. A broken pipe never supplies clean EOF.
    for (int length : {int(unknownLength), 4}) {
        for (auto part : {std::string("\0",1), std::string("\0\4a",3)}) {
            Transfer s(h1);
            auto job=request(length);
            s.http->submit(job);
            sim::input=part;
            s.flush();
            CHECK(job->sent && job->waitUpload && !job->uploaded && !job->complete);
            sim::producerClosed=true;
            s.http->pump();
            s.flush();
            CHECK(job->complete && !job->uploaded && !job->announced);
            CHECK(job->failure==(h1 ? "H1_UPLOAD" : "H2_UPLOAD"));
        }
    }
}

void downloadIdle(bool h1) {
    Transfer s(h1);
    auto job=request(-1,27,100);
    auto& timing=job->timing.emplace(sim::Timer::now());
    ms=20;
    timing.submit(-1,7,2,1);
    s.http->submit(job);
    CHECK(s.flush() && job->remaining() == 7);
    ms=25;
    CHECK(job->headers(200,{}) && job->remaining() == 100);
    ms=95;
    const std::array<uint8_t,1> part{1};
    CHECK(job->body(part) && job->remaining() == 100);
    ms=145;
    sim::drainBlocked=true;
    job->drain();
    CHECK(job->body({}) && job->remaining() == 50);
    ms=160;
    sim::drainBlocked=false;
    job->drain();
    CHECK(!job->buffered() && job->remaining() == 100);
    ms=260;
    CHECK(expired(job));
    job->closePipes("TIMEOUT");
    CHECK(timing.ms(Phase::queue)==20 && timing.ms(Phase::connect)==-1);
    CHECK(timing.ms(Phase::send)==0 && timing.ms(Phase::headers)==5);
    CHECK(timing.connection==7 && timing.ordinal==2 && timing.siblings==1);
}

void isolatedStreams() {
    Transfer s;
    auto active=request(3,100,50), stalled=request(3,100,50,12), readOnly=request(-1);
    auto& timing=readOnly->timing.emplace(sim::Timer::now());
    ms=40;
    s.http->submit(active);
    s.http->submit(stalled);
    timing.submit(-1,3,3,2);
    s.http->submit(readOnly);
    CHECK(s.flush());
    ms=70;
    sim::input="x";
    s.http->pump();
    CHECK(s.flush());
    CHECK(active->remaining() == 50 && stalled->remaining() == 20 && readOnly->remaining() == 30);
    ms=85;
    // The ACK of the peer's initial SETTINGS must not extend any stream.
    const std::array<uint8_t,9> settings{0,0,0,4,0,0,0,0,0};
    s.http->receive(settings);
    CHECK(s.flush());
    ms=90;
    CHECK(expired(stalled) && active->remaining() == 30 && readOnly->remaining() == 10);
    s.http->cancel(readOnly);
    readOnly->closePipes("CANCELED");
    CHECK(!readOnly->announced && timing.phase==Phase::headers && timing.ms(Phase::headers)==50);
    CHECK(timing.ms(Phase::tls)==-1 && timing.siblings==2 && timing.ordinal==3);
}

void canceledWriteDoesNotCreditNewStream() {
    Transfer s;
    auto old=request(2,100,30);
    s.http->submit(old);
    s.flush();
    ms=10;
    sim::input="x";
    sim::writable=0;
    s.http->pump();
    CHECK(!s.flush() && s.writing());
    s.http->cancel(old);
    old->closePipes("CANCELED");
    auto next=request(3);
    s.http->submit(next);
    ms=20;
    sim::writable=static_cast<int>(s.outgoing.size()-s.sent);
    CHECK(s.flush() && next->remaining() == 90 && old->remaining() == 10);
}

void continuedHeaders() {
    Transfer s;
    s.flush(); // preface and initial settings
    auto job=request(5,100,30);
    job->requestHeaders.emplace_back("x-long",std::string(32000,'~'));
    s.http->submit(job);
    ms=10;
    sim::writable=1;
    CHECK(s.flush() && job->remaining() == 30);
    ms=20;
    sim::writable=static_cast<int>(s.outgoing.size()-s.sent);
    CHECK(s.flush() && job->remaining() == 30);
    CHECK(s.writing() && s.outgoing.size()>=9 && s.outgoing[3]==9); // CONTINUATION
    ms=40;
    sim::writable=1;
    CHECK(s.flush() && job->remaining() == 30);
}

void timedReadHeaders(bool h1) {
    Transfer s(h1);
    s.flush();
    auto job=request(-1,15000);
    auto& timing=job->timing.emplace(sim::Timer::now());
    job->requestHeaders.emplace_back("x-long",std::string(32000,'~'));
    timing.submit(-1,1,1,0);
    s.http->submit(job);
    sim::writable=1;
    CHECK(s.flush());
    sim::writable=static_cast<int>(s.outgoing.size()-s.sent);
    CHECK(s.flush() && s.writing()); // second header fragment is blocked
    ms=7000;
    sim::writable=INT_MAX;
    CHECK(s.flush() && !s.writing());
    ms+=20;
    CHECK(job->headers(200,{}));
    CHECK(timing.ms(Phase::send)==7000 && timing.ms(Phase::headers)==20);
}

void abortContinuedHeaders(bool h1, CancelReason reason) {
    Transfer s(h1);
    s.flush();
    auto sibling=request(-1,1000);
    if(!h1) {
        s.http->submit(sibling);
        CHECK(s.flush() && sibling->headersWritten && !sibling->writePending);
    }
    auto job=request(-1);
    job->requestHeaders.emplace_back("x-large",std::string(32000,'~'));
    s.http->submit(job);
    sim::writable=1;
    CHECK(s.flush() && job->sent && job->writePending && !job->headersWritten);
    sim::writable=static_cast<int>(s.outgoing.size()-s.sent)+1;
    CHECK(s.flush() && job->writePending && !job->headersWritten);
    if(!h1) CHECK(s.outgoing[3]==9);
    const bool timeout=reason==CancelReason::timeout;
    if(timeout) { ms=100; CHECK(expired(job)); }
    s.http->cancel(job,reason);
    job->closePipes(timeout ? "TIMEOUT" : "CANCELED");
    CHECK(job->response.fd<0);
    if(h1) { CHECK(s.http->draining()); return; }
    // The peer must still be able to finish the already submitted stream,
    // including when the timeout has stopped new admissions.
    if(!timeout) CHECK(s.http->capacity()==3);
    const uint8_t reply[]={0,0,0,4,0,0,0,0,0, 0,0,1,1,5,0,0,0,1,0x88};
    s.http->receive(reply);
    CHECK(sibling->complete && sibling->failure.empty() && sibling->status==200);
    sim::writable=INT_MAX;
    for(int i=0;i<8 && s.flush();++i) {}
    CHECK(!s.writing() && sibling->headersWritten && !sibling->writePending);
}

void fullResponsePipe(bool broken) {
    Transfer s;
    auto slow=request(-1), fast=request(-1);
    s.http->submit(slow);
    s.http->submit(fast);
    CHECK(s.flush());
    const uint8_t headers[]={0,0,0,4,0,0,0,0,0, 0,0,0,4,1,0,0,0,0,
                             0,0,1,1,4,0,0,0,1,0x88};
    s.http->receive(headers);
    const std::array<uint8_t,9+16384> data={0,64,0,0,0,0,0,0,1};
    for(size_t n=0;n<responseWindow;n+=16384) {
        s.http->receive(data);
        CHECK(slow->buffered()==n+16384);
    }
    sim::brokenPipe=broken;
    sim::drainBlocked=!broken;
    slow->drain();
    CHECK(slow->buffered()==responseWindow && slow->canceled==broken);
    s.http->cancel(slow,broken ? CancelReason::caller : CancelReason::timeout);
    CHECK(!s.http->draining());
    slow->closePipes(broken ? "CANCELED" : "TIMEOUT");
    const uint8_t reply[]={0,0,1,1,4,0,0,0,3,0x88, 0,0,1,0,1,0,0,0,3,'x'};
    s.http->receive(reply);
    CHECK(fast->complete && fast->failure.empty() && fast->buffered()==1);
    sim::brokenPipe=sim::drainBlocked=false;
    fast->drain();
    CHECK(fast->takeConsumed()==1 && !fast->buffered());
}

void bodyRestoresReuse() {
    Transfer s;
    auto live=request(-1), silent=request(-1);
    s.http->submit(live);
    s.flush();
    const uint8_t head[]={0,0,0,4,0,0,0,0,0, 0,0,1,1,4,0,0,0,1,0x88};
    s.http->receive(head);
    s.http->submit(silent);
    s.flush();
    CHECK(silent->headersWritten);
    s.http->cancel(silent);
    CHECK(!s.http->draining() && !s.http->capacity());
    const uint8_t empty[]={0,0,0,0,0,0,0,0,1};
    s.http->receive(empty);
    CHECK(!s.http->capacity());
    const uint8_t part[]={0,0,1,0,0,0,0,0,1,'x'};
    s.http->receive(part);
    CHECK(s.http->capacity()==3 && live->buffered()==1);
}

void admissionDuringResponse() {
    Transfer s;
    s.tls.protocol="h2";
    auto slow=request(-1);
    s.http->submit(slow);
    s.uses=1;
    CHECK(s.flush());
    // Allow exactly one stream, restore multiplexing, then retire while
    // stream 1 is still open. The original response must survive all three.
    std::array<uint8_t,15> settings{0,0,6,4,0,0,0,0,0,0,3,0,0,0,1};
    s.http->receive(settings);
    CHECK(s.capacity(1)==0);
    settings.back()=4;
    s.http->receive(settings);
    CHECK(s.capacity(1)==3);
    const std::array<uint8_t,17> goaway{0,0,8,7,0,0,0,0,0,0,0,0,1,0,0,0,0};
    s.http->receive(goaway);
    CHECK(s.capacity(1)==0 && !slow->complete);
    const uint8_t reply[]={0,0,1,1,5,0,0,0,1,0x88};
    s.http->receive(reply);
    CHECK(slow->complete && slow->status==200 && slow->failure.empty() && s.capacity(0)==0);
}

void stalledEch(sim::Scenario scenario, const char* expected, int count=3) {
    sim::scenario=scenario;
    sim::attempts=ms=0;
    Plan plan;
    plan.config={1};
    plan.addresses={{1,2,3,4},{5,6,7,8}};
    auto job=request(4,8000);
    auto& timing=job->timing.emplace(sim::Timer::now());
    Session session;
    std::string result;
    try {
        session.open(nullptr,nullptr,plan,19,*job,[&]{return job->remaining();});
        CHECK(session.capacity(0)==1 && job->remaining()==4500);
        CHECK(session.peer==plan.addresses.front()); // final connection after ECH retry
        session.uses=1;
        CHECK(session.capacity(0)==0);
        result=session.state;
    } catch(const std::runtime_error& e) {
        CHECK(!session.http);
        result=e.what();
    }
    if(result!=expected)
        std::fprintf(stderr,"expected %s, got %s\n",expected,result.c_str());
    CHECK(ms==(scenario==sim::Scenario::timeout ? 8000 : 3500));
    job->closePipes(result);
    CHECK(timing.rounds==count && timing.ms(Phase::tls)==ms && timing.ms(Phase::proxy)==-1);
    CHECK(result==expected && sim::attempts==count && !job->sent && sim::writable==INT_MAX);
}

void supplementPool() {
    const Bytes v4{93,90,80,2}, v6(16,1);
    Plan original;
    original.host="reader.test";
    original.addresses={v4};
    original.config={3};
    original.scope="native:1:1:CONFIGURED:1";

    // A successful peer may move to the front of the next answer. Keeping the
    // same addresses must not lose the pool hit or relax the rest of the key.
    auto both=original;
    both.addresses.push_back({93,90,80,3});
    auto preferred=both;
    std::swap(preferred.addresses[0],preferred.addresses[1]);
    CHECK(both.sameRoute(preferred) && both.matchesHint(preferred));
    for (const int option : {webview::kMlDsa, webview::kLegacyAlps, webview::kNoAlps,
                             webview::kNoHybridGroup, webview::kHybridGroupOnly,
                             webview::kClientHelloPadding}) {
        preferred.capabilities=option;
        CHECK(!both.sameRoute(preferred) && !both.matchesHint(preferred));
    }
    preferred.capabilities=0;
    preferred.addresses[1]={93,90,80,4};
    CHECK(!both.matchesHint(preferred));

    auto verify=[&](Plan initial, const std::vector<Bytes>& extra, bool valid, bool cancel,
                    const std::string& error, const std::vector<Bytes>& expected) {
        auto job=request(-1);
        const auto old=initial;
        job->beginResolution(initial);
        CHECK(initial.fresh && !job->settle(initial));
        job->other->addresses=extra;
        job->other->valid=valid;
        job->other->ready=true;
        CHECK(!job->settle(initial));
        job->announced=true;
        job->finish(error);
        job->canceled=cancel;
        const bool settled=job->settle(initial);
        auto key=old;
        if(expected.empty()){
            CHECK(!settled && initial.fresh && initial.addresses==old.addresses);
        } else {
            key.addresses=expected;
            CHECK(settled && initial==key);
        }
    };
    verify(original,{},true,false,"",{v4});
    verify(original,{v6},true,false,"",{v4,v6});
    auto full=original;
    full.addresses.push_back(v6);
    auto partial=original;
    CHECK(full.matchesHint(partial) && full.matchesHint(full));
    partial.addresses={v6};
    CHECK(full.matchesHint(partial) && full!=partial);
    partial.scope="other";
    CHECK(!full.matchesHint(partial));
    full.addresses.push_back(v4);
    CHECK(!full.matchesHint(original));
    verify(original,{},false,false,"",{});
    verify(original,{v6},true,true,"",{});
    verify(original,{v6},true,false,"TIMEOUT",{});
    verify(original,{v4},true,false,"",{});
    auto reverse=original;
    reverse.addresses={v6};
    verify(reverse,{v4},true,false,"",{v4,v6});
    const Bytes v4b{93,90,80,1}, v6b(16,2);
    reverse.addresses={v6b,v6};
    verify(reverse,{v4,v4b},true,false,"",{v4,v4b,v6b,v6});
    reverse.addresses.assign(255,v6);
    verify(reverse,{v4,v4b},true,false,"",{});
    auto unresolved=request(-1);
    unresolved->beginResolution(reverse);
    unresolved->announced=true;
    unresolved->finish("");
    CHECK(!unresolved->settle(reverse) && reverse.fresh);
    original.fresh=true;
    verify(original,{},true,false,"",{});
}

void disconnectedPipe() {
    using namespace std::chrono_literals;
    sim::scenario=sim::Scenario::disconnected;
    JavaVM vm;
    JNIEnv env;
    Engine engine(&vm,nullptr);
    Plan plan;
    plan.host="reader.test";
    plan.addresses={{93,90,80,2}};
    auto start=[&](int id) {
        auto job=request(-1,15000,60000);
        job->response.reset(10+id);
        engine.begin(id,job);
        engine.submit(id,plan);
        return job;
    };
    auto check=[](const Task& job) {
        std::unique_lock lock(job->lock);
        CHECK(job->notify.wait_for(lock,2s,[&]{return job->terminal;}));
        CHECK(job->failure.empty() && job->status==200);
    };
    auto first=start(1);
    CHECK(sim::pipeBlocked.get_future().wait_for(2s)==std::future_status::ready);
    check(start(2));
    sim::readable=true;
    yt::write(sim::firstWake,nullptr,1);
    check(first);
    engine.close(&env);
    CHECK(sim::delivered==4096 && sim::attempts==2);
}

void connectionReuse(std::string_view scenario) {
    using namespace std::chrono_literals;
    sim::scenario=sim::Scenario::resume;
    sim::closeAfterReply=scenario=="closed";
    JavaVM vm;
    JNIEnv env;
    Engine engine(&vm,nullptr);
    Plan plan;
    plan.host="reader.test";
    plan.addresses={{93,90,80,2}};
    int64_t previous=0;
    auto start=[&](int id, int64_t length=-1) {
        auto job=request(length,30000,30000);
        job->timing.emplace(sim::Timer::now());
        engine.begin(id,job);
        engine.submit(id,plan);
        return job;
    };
    auto await=[](const Task& job) {
        std::unique_lock lock(job->lock);
        CHECK(job->notify.wait_for(lock,2s,[&]{return job->terminal;}));
    };
    auto fetch=[&](int id) {
        auto job=start(id);
        await(job);
        const auto& timing=*job->timing;
        CHECK(job->failure.empty() && job->status==200);
        CHECK(timing.connection>0 && (timing.connection==previous)==job->reused);
        CHECK(timing.ordinal==(job->reused ? 2 : 1) && timing.rounds==!job->reused);
        previous=timing.connection;
        return job->reused;
    };
    CHECK(!fetch(1));
    auto parked=sim::parked.get_future();
    if(sim::closeAfterReply){
        CHECK(parked.wait_for(2s)==std::future_status::ready);
        engine.close(&env);
        return;
    } else if(scenario=="pipe_read" || scenario=="pipe_write"){
        // Make the last local operation occur just before the reuse deadline.
        // Only receipt of data from the peer can start a new 20 s window.
        const bool uploading=scenario=="pipe_read";
        if(uploading) {
            sim::silent=true;
            sim::elapsedAwake=19999;
            sim::input.assign("\0\1X",3);
        } else sim::drainBlocked=true;
        auto job=start(2,uploading ? unknownLength : -1);
        CHECK(parked.wait_for(2s)==std::future_status::ready);
        if(uploading) {
            CHECK(sim::input.empty() && job->waitUpload);
            engine.cancel(2);
        } else {
            CHECK(job->buffered()==1);
            sim::elapsedAwake=19999;
            sim::drainBlocked=false;
            yt::write(sim::firstWake,nullptr,1);
        }
        await(job);
        CHECK(job->timing->connection==previous);
        if(uploading) CHECK(job->failure=="CANCELED");
        else CHECK(job->status==200 && job->failure.empty() && !job->buffered());
        sim::elapsedAwake=20000;
        CHECK(!fetch(3));
    } else if(scenario=="resume" || scenario=="boundary"){
        sim::asleepMs=19999;
        CHECK(fetch(2));
        CHECK(parked.wait_for(2s)==std::future_status::ready);
        CHECK(engine.idleSetupMs(plan)>0);
        sim::asleepMs+=scenario=="boundary" ? 20000 : 42*60*1000;
        CHECK(engine.idleSetupMs(plan)==0);
        CHECK(!fetch(3));
    } else {
        sim::silent=true;
        auto pending=start(2);
        CHECK(parked.wait_for(2s)==std::future_status::ready);
        CHECK(pending->timing->connection==previous);
        if(scenario=="caller"){
            sim::elapsedAwake+=8500;
            engine.cancel(2);
            await(pending);
            CHECK(!fetch(3));
        } else {
            // Device sleep advances BOOTTIME without expiring the in-flight request.
            sim::asleepMs+=42*60*1000;
            CHECK(!fetch(3));
            CHECK(!pending->canceled);
            engine.cancel(2);
            await(pending);
        }
        CHECK(pending->failure=="CANCELED" && !pending->announced);
    }
    engine.close(&env);
    CHECK(sim::attempts==2 && sim::sent==3);
}

void connectionCapacity() {
    using namespace std::chrono_literals;
    sim::scenario=sim::Scenario::resume;
    sim::multiplexed=true;
    sim::silent=true;
    JavaVM vm;
    JNIEnv env;
    Engine engine(&vm,nullptr);
    Plan plan;
    plan.host="reader.test";
    plan.addresses={{127,0,0,1}};
    std::array<Task,8> calls;
    auto await=[](const Task& job) {
        std::unique_lock hold(job->lock);
        CHECK(job->notify.wait_for(hold,2s,[&]{return job->terminal;}));
        CHECK(job->status==200 && job->failure.empty() && job->response.fd<0);
    };
    for (int i=0;i<8;++i) {
        auto job=calls[i]=request(-1);
        job->timing.emplace(sim::Timer::now());
        engine.begin(i,job);
        engine.submit(i,plan);
        if(i==3) CHECK(sim::parked.get_future().wait_for(2s)==std::future_status::ready);
    }
    try { engine.begin(8,request(-1)); CHECK(false); }
    catch(const std::runtime_error& e) { CHECK(std::string_view(e.what())=="BUSY"); }
    for(int i=4;i<8;++i) await(calls[i]);
    for(int i=0;i<4;++i) {
        std::lock_guard hold(calls[i]->lock);
        CHECK(!calls[i]->announced && !calls[i]->terminal);
    }
    sim::silent=false;
    yt::write(sim::firstWake,nullptr,1);
    for(int i=0;i<4;++i) await(calls[i]);
    for(int i=0;i<8;++i) {
        CHECK(calls[i]->timing->connection==calls[i/4*4]->timing->connection);
        CHECK(calls[i]->timing->ordinal==i%4+1);
        engine.forget(i);
    }
    CHECK(calls[0]->timing->connection!=calls[4]->timing->connection);
    CHECK(sim::sent==8 && sim::attempts==2);
    engine.close(&env);
}

void releaseOrder() {
    using namespace std::chrono_literals;
    sim::scenario=sim::Scenario::release;
    JavaVM vm;
    JNIEnv env;
    Engine engine(&vm,nullptr);
    Worker worker(engine,Plan{});
    sim::releasing=&worker;
    auto job=request(1);
    auto& timing=job->timing.emplace(sim::Timer::now());
    CHECK(worker.post(job));
    {
        std::unique_lock lock(job->lock);
        CHECK(job->notify.wait_for(lock,2s,[&]{return job->terminal;}));
        CHECK(job->failure=="DIAL" && worker.idle());
        CHECK(timing.phase==Phase::connect && timing.ms(Phase::connect)>=0);
        CHECK(timing.ms(Phase::tls)==-1 && timing.connection==-1);
        CHECK(job->upload.fd<0 && job->response.fd<0);
    }
    worker.stopAndJoin();
    sim::releasing=nullptr;
    engine.close(&env);
}

void retiringWorker() {
    using namespace std::chrono_literals;
    sim::scenario=sim::Scenario::pool;
    JavaVM vm;
    JNIEnv env;
    Engine engine(&vm,nullptr);
    auto start=[&](int id) {
        Plan plan;
        plan.scope=std::to_string(id);
        auto job=request(-1);
        engine.begin(id,job);
        engine.submit(id,plan);
        return job;
    };
    // A failed connection leaves one idle worker per route.
    for(int i=0;i<sim::poolSize;++i) {
        auto job=start(i);
        std::unique_lock lock(job->lock);
        CHECK(job->notify.wait_for(lock,2s,[&]{return job->terminal;}));
        CHECK(job->failure=="DIAL");
        lock.unlock();
        engine.forget(i);
    }
    auto pending=request(-1);
    engine.begin(-1,pending);
    auto replacement=std::async(std::launch::async,[&]{return start(sim::poolSize);});
    CHECK(sim::blocked.get_future().wait_for(2s)==std::future_status::ready);
    auto cancel=std::async(std::launch::async,[&]{engine.cancel(-1);});
    const bool canceled=cancel.wait_for(1s)==std::future_status::ready && pending->canceled;
    // Closing must stop the other workers while the retired one is blocked.
    // The global trust reference must outlive every worker.
    auto closeEngine=std::async(std::launch::async,[&]{engine.close(&env);});
    const bool stopped=sim::othersDetached.get_future().wait_for(2s)==std::future_status::ready;
    const bool waiting=closeEngine.wait_for(50ms)==std::future_status::timeout;
    sim::resume.set_value();
    replacement.get();
    cancel.get();
    closeEngine.get();
    CHECK(canceled);
    CHECK(stopped && waiting && sim::deletedAt==sim::poolSize+1);
}
} // namespace
#undef close

int main(int argc,char** argv) {
    if(argc==2 && std::string_view(argv[1])=="capacity") { connectionCapacity(); return 0; }
    if(argc==2 && std::string_view(argv[1])=="release") { releaseOrder(); return 0; }
    if(argc==2 && std::string_view(argv[1])=="supplement") { supplementPool(); return 0; }
    if(argc==2 && std::string_view(argv[1])=="retirement") { retiringWorker(); return 0; }
    if(argc==2 && std::string_view(argv[1])=="disconnect") { disconnectedPipe(); return 0; }
    if(argc==2 && (std::string_view(argv[1])=="resume" || std::string_view(argv[1])=="boundary" ||
                  std::string_view(argv[1])=="caller" || std::string_view(argv[1])=="pipe_read" ||
                  std::string_view(argv[1])=="pipe_write" ||
                  std::string_view(argv[1])=="inflight" || std::string_view(argv[1])=="closed")) {
        connectionReuse(argv[1]); return 0;
    }
    if(argc==2 && std::string_view(argv[1])=="ech") {
        stalledEch(sim::Scenario::updated,"UPDATED");
        stalledEch(sim::Scenario::disabled,"FALLBACK");
        stalledEch(sim::Scenario::repeat,"ECH_REPEAT_REJECTION");
        stalledEch(sim::Scenario::certificate,"TLS_CERTIFICATE",2);
        stalledEch(sim::Scenario::protocol,"TLS_HANDSHAKE",2);
        stalledEch(sim::Scenario::timeout,"TIMEOUT");
        return 0;
    }
    CHECK(argc==1 || (argc==2 && std::string_view(argv[1])=="h1"));
    const bool h1=argc==2;
    sustainedUpload(h1);
    stalledWrite(h1);
    timedReadHeaders(h1);
    abortContinuedHeaders(h1,CancelReason::caller);
    abortContinuedHeaders(h1,CancelReason::timeout);
    if(!h1) concurrentDownload();
    for(bool streaming:{false,true}) {
        earlyResponse(h1,streaming,false,false);
        earlyResponse(h1,streaming,true,true);
        earlyResponse(h1,streaming,true,false);
    }
    unknownLengthUpload(h1);
    interruptedUpload(h1);
    idleProducer(h1);
    downloadIdle(h1);
    if(!h1) {
        admissionDuringResponse();
        isolatedStreams();
        canceledWriteDoesNotCreditNewStream();
        continuedHeaders();
        fullResponsePipe(false);
        fullResponsePipe(true);
        bodyRestoresReuse();
    }
}
