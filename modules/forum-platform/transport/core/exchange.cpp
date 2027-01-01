#include "session.hpp"
#include <fcntl.h>
#include <poll.h>
#include <cerrno>
#include <algorithm>
#include <climits>
#include <stdexcept>
#ifdef __ANDROID__
#include <cstddef>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#endif

namespace yt {
void ExchangeTiming::accumulate(Clock::time_point now) noexcept {
    auto& total=elapsed[static_cast<size_t>(phase)];
    total=std::max(total,Clock::duration::zero())+(now-*since);
}

void ExchangeTiming::enter(Phase next) noexcept {
    if(!since) return;
    auto now=Clock::now();
    accumulate(now);
    since=now;
    phase=next;
    if(next==Phase::connect) ++rounds;
}

int64_t ExchangeTiming::ms(Phase p) const noexcept {
    const auto time=elapsed[static_cast<size_t>(p)];
    return time<Clock::duration::zero() ? -1 : std::chrono::duration_cast<std::chrono::milliseconds>(time).count();
}

#ifdef __ANDROID__
// Kernel counters describe the whole socket to the next hop (possibly a
// proxy), including sibling streams. Unavailable counters are never zeroed.
static bool tcpSample(int fd, tcp_info& info) noexcept {
    socklen_t bytes=sizeof(info);
    return fd>=0 && getsockopt(fd,IPPROTO_TCP,TCP_INFO,&info,&bytes)==0 &&
        bytes>=offsetof(tcp_info,tcpi_total_retrans)+sizeof(info.tcpi_total_retrans);
}
#endif

void ExchangeTiming::submit(int fd, int64_t id, int64_t index, size_t active) noexcept {
    enter(Phase::send);
    connection=id;
    ordinal=index;
    siblings=static_cast<int64_t>(active);
    socket=fd;
#ifdef __ANDROID__
    tcp_info info{};
    if(tcpSample(socket,info)){
        initialRttUs=info.tcpi_rtt;
        initialRetransmits=info.tcpi_total_retrans;
    }
#endif
}

void ExchangeTiming::stop(bool socketLive) noexcept {
    if(!since) return;
    accumulate(Clock::now());
    since.reset();
#ifdef __ANDROID__
    tcp_info info{};
    if(socketLive && tcpSample(socket,info)){
        finalRttUs=info.tcpi_rtt;
        unacked=info.tcpi_unacked;
        if(initialRetransmits>=0 && info.tcpi_total_retrans>=initialRetransmits)
            retransmits=info.tcpi_total_retrans-initialRetransmits;
    }
#else
    (void)socketLive;
#endif
}

static void nonblock(int fd) {
    int flags=fcntl(fd,F_GETFL);
    if(flags<0 || fcntl(fd,F_SETFL,flags|O_NONBLOCK)<0) throw std::runtime_error("PIPE");
}

Work::Work(File in,File out,int timeoutMs,int idleMs):upload(std::move(in)),response(std::move(out)),
    idleTimeout(idleMs), until(Clock::now()+std::chrono::milliseconds(timeoutMs)) {
    if(upload.fd>=0) nonblock(upload.fd);
    nonblock(response.fd);
}

void Work::progress() noexcept {
    const auto now=Clock::now();
    if(now<until) until=now+idleTimeout;
}

void Work::writeProgress() noexcept {
    // For reads, separate handing bytes to TLS from waiting for final headers.
    if(timing && timing->phase==Phase::send && length==-1 && headersWritten)
        timing->enter(Phase::headers);
    // A body producer gets its first idle interval once request headers leave.
    // Bodyless calls still share the original budget up to the response headers.
    if(!complete && (length>0 || length==unknownLength)) progress();
}

int Work::remaining() const {
    if(canceled.load()) throw std::runtime_error("CANCELED");
    auto left=until-Clock::now();
    if(left<=Clock::duration::zero()) throw std::runtime_error("TIMEOUT");
    return int(std::min<int64_t>(INT_MAX,std::chrono::ceil<std::chrono::milliseconds>(left).count()));
}

bool Work::uploadReady() const noexcept {
    // Other streams can keep the worker busy without ever entering the
    // blocking poll. HUP and errors must also wake the suspended producer.
    if(!waitUpload) return true;
    pollfd input{upload.fd,POLLIN,0};
    return poll(&input,1,0)!=0;
}

int Work::readUpload(uint8_t* dst,size_t n) noexcept {
    waitUpload=false;
    if(canceled.load() || complete) return -1;
    if(uploaded || provided==length || length==-1) return 0;
    if(upload.fd<0 || !n) return -1;
    auto pull=[&](uint8_t* data,size_t limit) -> int {
        ssize_t got;
        do { got=read(upload.fd,data,limit); } while(got<0 && errno==EINTR);
        if(got<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) { waitUpload=true; return -2; }
        return got<=0 ? -1 : int(got);
    };
    if(length==unknownLength) {
        // The producer writes a zero record only after a clean EOF. A closed
        // pipe in either a prefix or its payload is an aborted request.
        if(!recordLeft) {
            while(lengthBytes<2) {
                int got=pull(recordLength+lengthBytes,2-lengthBytes);
                if(got<0) return got;
                lengthBytes+=got;
            }
            lengthBytes=0;
            recordLeft=(size_t(recordLength[0])<<8)|recordLength[1];
            if(!recordLeft){uploaded=true; upload.reset(); return 0;}
        }
        int got=pull(dst,std::min(n,recordLeft));
        if(got>0) recordLeft-=got;
        return got;
    }
    int got=pull(dst,std::min<uint64_t>(n,length-provided));
    if(got<0) return got;
    provided+=got;
    if(provided==length) { uploaded=true; upload.reset(); }
    return got;
}

bool Work::headers(int code, Headers f) noexcept {
    if(complete || canceled.load() || code<200 || code>599) return false;
    {
        std::lock_guard hold(lock);
        if(announced) return false;
        if(timing) timing->stop(true);
        status=code;
        if(protocol=="http/1.1" || code>=300){
            waitUpload=false;
            upload.reset();
        }
        fields=std::move(f);
        progress();
        announced=true;
    }
    notify.notify_all();
    return true;
}

bool Work::body(std::span<const uint8_t> part) noexcept {
    if(!announced || complete || part.size()>responseWindow-queued || canceled.load()) return false;
    if(part.empty()) return true;
    try {
        // Tiny DATA frames cannot force one allocation per byte.
        if(blocks.empty() || blocks.back().size()+part.size()>32768) blocks.emplace_back();
        auto& b=blocks.back();
        b.insert(b.end(),part.begin(),part.end());
        queued+=part.size();
        progress();
        return true;
    } catch (...) { return false; }
}

void Work::drain() {
    while(!blocks.empty()) {
        auto& b=blocks.front();
        auto n=write(response.fd,b.data()+first,b.size()-first);
        if(n<0 && errno==EINTR) continue;
        if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) return;
        if(n<=0) { canceled.store(true); return; }
        consumed+=n; first+=n; queued-=n;
        progress();
        if(first==b.size()) { blocks.pop_front();first=0; }
    }
}

void Work::finish(const std::string& reason) noexcept {
    if(complete) return;
    complete=true;
    failure=reason;
    if(!announced && failure.empty()) failure="NO_HEADERS";
    waitUpload=false;
    upload.reset();
}

void Work::closePipes(const std::string& reason) {
    if(timing) timing->stop(false);
    if(!complete) finish(reason);
    if(failure.empty() && !reason.empty()) failure=reason;
    response.reset();
    upload.reset();
}
}
