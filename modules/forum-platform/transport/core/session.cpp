#include "session.hpp"
#include <openssl/err.h>
#include <sys/eventfd.h>
#include <poll.h>
#include <signal.h>
#include <time.h>
#include <algorithm>
#include <array>
#include <cerrno>
#include <stdexcept>
#include <string_view>

namespace yt {
using namespace std::chrono_literals;
namespace {
constexpr auto idleLimit=20'000ms;
// The peer's idle timeout keeps running while Android is suspended.
std::optional<std::chrono::nanoseconds> bootTime() {
    timespec time{};
    if(clock_gettime(CLOCK_BOOTTIME,&time)!=0) return std::nullopt;
    return std::chrono::seconds(time.tv_sec)+std::chrono::nanoseconds(time.tv_nsec);
}

void consumeWake(int fd) {
    uint64_t tick;
    while (read(fd,&tick,sizeof tick)<0 && errno==EINTR) {}
}
int multiplex(pollfd* fds,size_t n,int ms) {
    int ret = poll(fds,n,ms);
    if(ret<0 && errno==EINTR) return 0;
    if(ret<0) throw std::runtime_error("POLL");
    if(fds[0].revents) consumeWake(fds[0].fd);
    return ret;
}
struct Session {
    File net;
    TlsResult tls;
    Bytes peer;
    std::unique_ptr<Protocol> http;
    std::string state;
    inline static std::atomic<int64_t> nextId{};
    const int64_t id=++nextId;
    int64_t uses=0;
    bool writeNeedsRead=false;
    bool readNeedsWrite=false;

    size_t capacity(size_t active) const {
        // A one-use ECH result belongs to the first exchange, even on HTTP/2.
        if(ephemeral && uses) return 0;
        const size_t limit=ephemeral || tls.protocol!="h2" ? 1 : maxStreamsPerConnection;
        return active<limit ? std::min(limit-active,http->capacity()) : 0;
    }
    bool ephemeral=false;
    int setupMs=0;
    Bytes outgoing;
    std::weak_ptr<Exchange> outgoingOwner;
    bool endsHeaders=false;
    size_t sent=0;

    void open(JNIEnv* env,jclass trust,const Plan& plan,int wake,Work& owner,
              const std::function<int()>& remaining) {
        const auto started=Clock::now();
        struct StalledHandshake {};
        auto firstDeadline=Clock::time_point::max();
        auto wait=[&](short events){
            while(true){
                int ms=remaining();
                if(!events) return;
                if(firstDeadline!=Clock::time_point::max()){
                    auto left=firstDeadline-Clock::now();
                    if(left<=Clock::duration::zero()) throw StalledHandshake{};
                    ms=std::min(ms,int(std::chrono::ceil<std::chrono::milliseconds>(left).count()));
                }
                pollfd fds[]={{wake,POLLIN,0},{net.fd,events,0}};
                if(multiplex(fds,2,ms) && fds[1].revents){ remaining(); return; }
            }
        };
        AddressUpdate update;
        if (owner.other) update = [&owner]() {
            return owner.other->ready.load() ? &owner.other->addresses : nullptr;
        };
        const Bytes* firstAddress=nullptr;
        auto connectTls=[&](const Bytes& list,bool initial=false,const Bytes* defer=nullptr){
            firstDeadline=Clock::time_point::max();
            remaining();
            if(owner.timing) owner.timing->enter(Phase::connect);
            const auto connected=plan.proxy
                ? dial(plan.addresses,plan.proxy->port,wake,remaining)
                : dial(plan.addresses,plan.port,wake,remaining,defer,update);
            net.reset(connected.fd);
            if(plan.proxy){
                // The plan contains only proxy addresses. Do not resolve or dial the origin.
                if(owner.timing) owner.timing->enter(Phase::proxy);
                establishProxy(*plan.proxy,net.fd,plan.host,plan.port,wait);
            } else {
                if(initial) firstAddress=connected.address;
                peer=*connected.address;
            }
            wait(0);
            // Bound only the first direct handshake. A slow network gets a
            // single fresh socket within the original deadline, before HTTP.
            // A queued call can shorten the poll, but it does not own this handshake.
            if(initial && !plan.proxy && owner.until-Clock::now()>=6s) firstDeadline=Clock::now()+3500ms;
            if(owner.timing) owner.timing->enter(Phase::tls);
            tls=handshake(env,trust,net.fd,plan.host,list,plan.capabilities,wait);
        };
        bool unsupported=false;
        try { connectTls(plan.config,true); }
        catch(const StalledHandshake&){
            net.reset();
            // Only this attempt defers the stalled peer. Authenticated ECH
            // rejection still uses the single retry below, on the same deadline.
            connectTls(plan.config,false,firstAddress);
        }
        catch(const std::runtime_error& e){
            // BoringSSL distinguishes a well-formed list with no usable entry from a
            // damaged list. It has emitted no ClientHello in this case.
            if(plan.config.empty() || std::string_view(e.what())!="TLS_ECH_UNSUPPORTED") throw;
            unsupported=true;
        }
        if(tls.rejected || unsupported){
            // Only the TLS verifier can report authenticated rejection. Never put
            // an application byte on that connection. Stay on the chosen endpoint set.
            Bytes retry=std::move(tls.retry);
            net.reset();
            connectTls(retry);
            if(tls.rejected) throw std::runtime_error("ECH_REPEAT_REJECTION");
            state=unsupported?"UNSUPPORTED":tls.accepted?"UPDATED":"FALLBACK";
            // Refreshed ECH material is for this one operation only.
            ephemeral=true;
        } else state=tls.accepted?"ACCEPTED":"PLAIN";
        if(!tls.ssl) throw std::runtime_error("TLS_HANDSHAKE");
        http=tls.protocol=="h2"?makeH2(tls.peerSettings()):makeH1();
        setupMs=int(std::chrono::ceil<std::chrono::milliseconds>(Clock::now()-started).count());
        if(owner.timing) owner.timing->enter(Phase::queue);
        remaining();
    }

    bool writing() const { return sent<outgoing.size(); }
    bool flush() {
        bool progress=false;
        for(unsigned i=0;i<8;i++){
            if(!writing()){
                auto next=http->output();
                if(next.bytes.empty()) break;
                if(next.bytes.size()>(1u<<20)) throw std::runtime_error("FRAME_SIZE");
                outgoing.assign(next.bytes.begin(),next.bytes.end());
                outgoingOwner=std::move(next.owner);
                endsHeaders=next.endsHeaders;
                sent=0;
            }
            // Retain the exact buffer and length across SSL_ERROR_WANT_*.
            ERR_clear_error();
            int ret=SSL_write(tls.ssl.get(),outgoing.data()+sent,int(outgoing.size()-sent));
            writeNeedsRead=false;
            if(ret>0){
                sent+=size_t(ret);
                if(auto owner=outgoingOwner.lock()){
                    owner->writePending=writing();
                    if(endsHeaders && !owner->writePending) owner->headersWritten=true;
                    owner->writeProgress();
                }
                progress=true;
                continue;
            }
            int err=SSL_get_error(tls.ssl.get(),ret);
            if(auto owner=outgoingOwner.lock()) owner->writePending=true;
            if(err==SSL_ERROR_WANT_READ) writeNeedsRead=true;
            else if(err!=SSL_ERROR_WANT_WRITE) throw std::runtime_error("TLS_WRITE");
            break;
        }
        return progress;
    }
    enum class Input { none, progress, closed };
    Input input(){
        uint8_t bytes[16384];
        ERR_clear_error();
        int ret=SSL_read(tls.ssl.get(),bytes,sizeof bytes);
        readNeedsWrite=false;
        if(ret>0){
            http->receive({bytes,size_t(ret)});
            return Input::progress;
        }
        int err=SSL_get_error(tls.ssl.get(),ret);
        if(err==SSL_ERROR_WANT_WRITE) readNeedsWrite=true;
        else if(err==SSL_ERROR_ZERO_RETURN){ http->receive({});return Input::closed; }
        else if(err!=SSL_ERROR_WANT_READ) throw std::runtime_error("TLS_READ");
        return Input::none;
    }
    short events(bool canRead) const {
        short result = canRead || (writing() && writeNeedsRead) ? POLLIN : 0;
        if((writing() && !writeNeedsRead) || readNeedsWrite) result|=POLLOUT;
        return result;
    }
};
}

Worker::Worker(Engine& owner, const Plan& p)
    :plan(p),wake(eventfd(0,EFD_CLOEXEC|EFD_NONBLOCK)),engine(owner) {
    if(wake.fd<0) throw std::runtime_error("EVENTFD");
    thread=std::thread(&Worker::run,this);
}
Worker::~Worker(){ stopAndJoin(); }
void Worker::stopAndJoin(){
    if(!thread.joinable()) return;
    stop();
    thread.join();
}
void Worker::stop(){ stopping=true;signal(); }
void Worker::signal() const {
    uint64_t one=1;
    while(write(wake.fd,&one,sizeof one)<0 && errno==EINTR) {}
}
bool Plan::sameRoute(const Plan& next) const {
    if(*this==next) return true;
    // Only the order of direct candidates may differ. An old answer with
    // even one extra or missing address still requires a new connection.
    if(proxy || next.proxy || host!=next.host || addresses.size()!=next.addresses.size() ||
       addresses.size()<2 || addresses==next.addresses) return false;
    auto reordered=*this;
    reordered.addresses=next.addresses;
    return reordered==next && std::is_permutation(addresses.begin(),addresses.end(),next.addresses.begin());
}
bool Plan::matchesHint(const Plan& partial) const {
    if(sameRoute(partial)) return true;
    if(proxy || partial.addresses.empty() || partial.addresses.size()>=addresses.size()) return false;
    // Only the idle-cost hint may ignore the family still being resolved.
    auto known=*this;
    const auto family=partial.addresses.front().size();
    std::erase_if(known.addresses,[family](const Bytes& ip){return ip.size()!=family;});
    return known.sameRoute(partial);
}

// Read by the I/O owner or under gate. Expiration governs new streams only.
int Worker::reuseRemainingMs() const {
    if(!lastPeerAt) return int(idleLimit.count());
    const auto now=bootTime();
    if(!now || *now<*lastPeerAt || *now-*lastPeerAt>=idleLimit) return 0;
    return int(std::chrono::ceil<std::chrono::milliseconds>(idleLimit-(*now-*lastPeerAt)).count());
}

void Worker::peerProgress() {
    std::lock_guard hold(gate);
    lastPeerAt=bootTime();
    if(!lastPeerAt) accepting=false;
}

int Worker::idleSetupMs(const Plan& expected) {
    std::lock_guard hold(gate);
    return !population && accepting && !stopping && availableMs && plan.matchesHint(expected) &&
        reuseRemainingMs() ? availableMs : 0;
}

void Work::beginResolution(Plan& plan) {
    other=std::make_unique<OtherFamily>();
    other->allowReuse=!plan.fresh;
    plan.fresh=true;
}

// Exclusive until both the response and the address selection have succeeded.
// The dial's original batches are no longer in use. Publish a complete plan
// for subsequent callers and for reconnects, preserving order within each family.
bool Work::settle(Plan& plan) const {
    if(canceled || !complete || !failure.empty()) return false;
    if(!other) return !plan.fresh;
    if(!other->allowReuse || !other->ready.load() || !other->valid ||
       plan.addresses.empty() || plan.addresses.size()+other->addresses.size()>256) return false;
    const auto family=plan.addresses.front().size();
    for(const auto& ip:other->addresses) if(ip.size()==family) return false;
    const auto at=family==4 ? plan.addresses.end() : plan.addresses.begin();
    plan.addresses.insert(at,other->addresses.begin(),other->addresses.end());
    plan.fresh=false;
    return true;
}

void Worker::publish(const Work& job, int setupMs) {
    std::lock_guard hold(gate);
    if(accepting && !stopping && job.settle(plan)) availableMs=setupMs;
}

bool Worker::post(const Task& job, const Plan* expected) {
    std::lock_guard hold(gate);
    // Reserve before handing off to the I/O thread, even when several calls arrive
    // during the first handshake. Engine::submit can then use another matching worker.
    if(!accepting || stopping || population>=streamLimit) return false;
    if(expected && !plan.sameRoute(*expected)) return false;
    // A delayed poll or an unfinished stream must not lend an old socket
    // to another request. A live sibling can still make progress.
    if(!reuseRemainingMs()){
        if(!population){ accepting=false; signal(); }
        return false;
    }
    availableMs=0;
    inbound.push_back(job);
    ++population;
    signal();
    return true;
}
void Worker::collect() {
    std::lock_guard hold(gate);
    while(!inbound.empty()){
        waiting.push_back(inbound.front());
        inbound.pop_front();
    }
}
void Worker::distribute(size_t slots) {
    const auto limit=active.size()+slots;
    if(streamLimit!=limit){
        std::lock_guard hold(gate);
        streamLimit=limit;
    }
    // A peer advertising zero streams before the first request can raise its
    // limit later. Don't keep dialing new connections for that same request.
    if(!limit) return;
    // Only the unsubmitted queue may move. Keep each call's registration,
    // cancellation, body and original deadline, including calls queued at ALPN.
    while(waiting.size()>slots){
        auto job=waiting[slots];
        waiting.erase(waiting.begin()+slots);
        try{
            engine.submit(job->id,plan);
            --population;
        }catch(const std::exception& e){release(job,e.what());}
    }
}
void Worker::release(const Task& job,const std::string& error) {
    job->closePipes(error);
    {
        std::lock_guard hold(gate);
        // A caller observing terminal can unregister and submit on another route.
        // Return the slot after closing both pipes, before publishing completion.
        if(--population==0){
            // Workers without a connection (e.g. a failed dial) also need a
            // finite lifetime. Pipe drain and cancellation never refresh a peer.
            if(!lastPeerAt) lastPeerAt=bootTime();
            if(!lastPeerAt || plan.fresh) accepting=false;
        }
    }
    {
        std::lock_guard hold(job->lock);
        job->terminal=true;
    }
    job->notify.notify_all();
}
void Worker::run() noexcept {
    sigset_t blocked;
    sigemptyset(&blocked);sigaddset(&blocked,SIGPIPE);
    pthread_sigmask(SIG_BLOCK,&blocked,nullptr);
    JNIEnv* env=nullptr;
    std::string failure="ENGINE_CLOSED";
    if(engine.vm->AttachCurrentThreadAsDaemon(&env,nullptr)==JNI_OK){
        try{process(env);}
        catch(const std::exception& e){ failure=e.what(); }
        catch(...){failure="SESSION_FAILURE";}
        engine.vm->DetachCurrentThread();
    } else failure="THREAD_ATTACH";
    {
        std::lock_guard hold(gate);
        accepting=false;
    }
    collect();
    for(auto& job:waiting) release(job,failure);
    for(auto& job:active) release(job,failure);
    waiting.clear();active.clear();
    ended=true;
}

void Worker::process(JNIEnv* env) {
    std::unique_ptr<Session> conn;
    auto resetConnection=[&]{
        conn.reset();
        std::lock_guard hold(gate);
        availableMs=0;
        lastPeerAt.reset();
        // Nothing remains to reuse or finish after an idle peer disconnects.
        if(!population) accepting=false;
        streamLimit=maxStreamsPerConnection;
    };
    auto discard=[&](const std::string& why){
        for(auto& task:active) if(task->timing) task->timing->stop(true);
        resetConnection();
        for(auto& task:active) if(!task->complete) task->finish(why);
    };
    // A worker can be inside a single connect/TLS poll while more calls join
    // this route. Their deadlines must shorten the poll, never fail its owner.
    auto pendingWait=[&](int upper, bool connecting){
        collect();
        auto i=waiting.begin();
        if(connecting) ++i;  // the caller owns the front entry throughout open()
        while(i!=waiting.end()){
            try{upper=std::min(upper,(*i)->remaining()); ++i;}
            catch(const std::runtime_error& e){release(*i,e.what());i=waiting.erase(i);}
        }
        return upper;
    };
    active.reserve(maxStreamsPerConnection);
    while(!stopping){
        int waitMs=pendingWait(int(idleLimit.count()),false);
        for(auto i=active.begin();i!=active.end();){
            auto& job=*i;
            std::string abort;
            if(job->buffered()) job->drain();
            try{waitMs=std::min(waitMs,job->remaining());}
            catch(const std::runtime_error& e){abort=e.what();}
            if(!abort.empty() || (job->complete && (!job->buffered() || !job->failure.empty()))){
                if(job->timing) job->timing->stop(conn!=nullptr);
                if(conn && !job->complete) {
                    if(conn->tls.protocol=="h2") {
                        conn->http->cancel(job,abort=="TIMEOUT" ? CancelReason::timeout : CancelReason::caller);
                        if(conn->http->draining()) {
                            // Stop admission before waking the failed call, even while siblings drain.
                            std::lock_guard hold(gate);
                            accepting=false;
                        }
                    } else resetConnection();
                }
                if(abort.empty() && conn && !conn->ephemeral && !conn->http->draining())
                    publish(*job,conn->setupMs);
                release(job,abort);
                i=active.erase(i);
            } else ++i;
        }
        if(stopping) break;
        // After EOF a completed body may still own a blocked pipe. It cannot
        // share a new protocol session. Hand off only calls still in the queue.
        if(!conn && !active.empty()) distribute(0);
        if(conn && active.empty() && (conn->http->draining() || (conn->uses && conn->ephemeral)))
            resetConnection();
        if(active.empty() && waiting.empty()){
            std::lock_guard hold(gate);
            if(!inbound.empty()) continue;
            waitMs=reuseRemainingMs();
            if(!accepting || !waitMs){accepting=false;break;}
        }

        if(!conn && active.empty() && !waiting.empty()){
            auto first=waiting.front();
            try{
                auto next=std::make_unique<Session>();
                next->open(env,engine.trust,plan,wake.fd,*first,[&](){
                    if(stopping) throw std::runtime_error("ENGINE_CLOSED");
                    return pendingWait(first->remaining(),true);
                });
                conn=std::move(next);
                peerProgress();
            }catch(const std::exception& e){
                waiting.pop_front(); release(first,e.what());
            }
            // New work, deadlines and cancellation may have changed during connect.
            continue;
        }

        bool progressed=false;
        bool canRead=true;
        if(conn){
            try {
                // Process idle peer shutdown (including GOAWAY) before reusing.
                if(conn->uses && active.empty() && !waiting.empty()){
                    auto r=conn->input();
                    if(r==Session::Input::closed || conn->http->draining()){
                        resetConnection();continue;
                    }
                }
                // Admission can precede suspend. Recheck before the protocol
                // owns a queued request, preserving its original deadline.
                const bool expired=conn->uses && !waiting.empty() && !reuseRemainingMs();
                if(expired && active.empty()){ resetConnection(); continue; }
                auto& http=*conn->http;
                auto slots=expired ? 0 : conn->capacity(active.size());
                distribute(slots);
                while(!waiting.empty() && slots){
                    auto job=waiting.front();
                    try { job->remaining(); }
                    catch(const std::runtime_error& e){waiting.pop_front();release(job,e.what());continue;}
                    job->protocol=conn->tls.protocol;
                    job->ech=conn->state;
                    job->reused=conn->uses!=0;
                    if(!conn->uses) job->verifiedPeer=std::move(conn->peer);
                    if(job->timing) job->timing->submit(conn->net.fd,conn->id,conn->uses+1,active.size());
                    active.push_back(job);
                    waiting.pop_front();
                    http.submit(job);
                    --slots;
                    ++conn->uses;
                    progressed=true;
                }
                http.pump();
                if(conn->flush()) progressed=true;
                if(conn->tls.protocol=="http/1.1"){
                    // A completed response can still be draining into its Java pipe.
                    // It no longer owns the parser or the next exchange's read window.
                    for(const auto& job:active) if(!job->complete && job->buffered()>=128*1024) canRead=false;
                }
                if(canRead){
                    const auto before=http.responses();
                    auto read=conn->input();
                    if(read==Session::Input::closed){discard("PEER_EOF"); continue;}
                    if(http.responses()!=before) peerProgress();
                    if(read==Session::Input::progress) progressed=true;
                }
            } catch(const std::exception& e) {
                discard(e.what());continue;
            }
        }
        if(progressed) continue;
        std::vector<pollfd> fds{{wake.fd,POLLIN,0}};
        if(conn){
            short events=conn->events(canRead);
            if(events) fds.push_back({conn->net.fd,events,0});
        }
        bool completed=false;
        for(const auto& job:active){
            if(job->waitUpload && job->upload.fd>=0)
                fds.push_back({job->upload.fd,POLLIN,0});
            if(job->buffered()) fds.push_back({job->response.fd,POLLOUT,0});
            else if(job->complete) completed=true;
        }
        if(completed) continue;
        multiplex(fds.data(),fds.size(),waitMs);
    }
}

void Engine::begin(int64_t id, const Task& job) {
    std::lock_guard hold(guard);
    if(closed) throw std::runtime_error("ENGINE_CLOSED");
    if(jobs.size()>=8 || !jobs.emplace(id,Registration{job,{}}).second)
        throw std::runtime_error("BUSY");
    job->id=id;
}

void Engine::submit(int64_t id,const Plan& plan){
    // Keep removed workers alive past the guard on every return and exception.
    // Join explicitly since cancel may briefly own a worker via its weak reference.
    struct Retirement {
        Engine& engine;
        std::array<std::shared_ptr<Worker>,maxWorkers> workers;
        size_t count=0;
        void add(const std::shared_ptr<Worker>& worker){
            if(!count) ++engine.retiringBatches;
            workers[count++]=worker;
        }
        ~Retirement(){
            if(!count) return;
            for(size_t i=0;i<count;++i) workers[i]->stopAndJoin();
            std::lock_guard hold(engine.guard);
            if(--engine.retiringBatches==0) engine.workersExited.notify_all();
        }
    } retired{*this,{}};
    std::lock_guard hold(guard);
    auto entry=jobs.find(id);
    if(closed || entry==jobs.end()) throw std::runtime_error("ENGINE_CLOSED");
    auto& r=entry->second;
    r.job->remaining();
    std::erase_if(pool,[&](const auto& worker){
        if(!worker->done()) return false;
        retired.add(worker);
        return true;
    });
    if(!plan.fresh) {
        for(auto& worker:pool){
            if(worker->post(r.job,&plan)){
                r.worker=worker;
                return;
            }
        }
    }
    if(pool.size()>=maxWorkers){
        auto idle=std::find_if(pool.begin(),pool.end(),[](const auto& x){return x->idle();});
        if(idle==pool.end()) throw std::runtime_error("BUSY");
        retired.add(*idle);
        pool.erase(idle);
    }
    auto w=std::make_shared<Worker>(*this,plan);
    pool.push_back(w);
    if(!w->post(r.job)) throw std::runtime_error("THREAD_ATTACH");
    r.worker=w;
}

int Engine::idleSetupMs(const Plan& expected) {
    std::lock_guard hold(guard);
    if(closed || proxy) return 0;
    for(auto& w:pool) {
        if(int ms=w->idleSetupMs(expected)) return ms;
    }
    return 0;
}

void Engine::finishAddresses(int64_t id, std::vector<Bytes> addresses, bool valid) {
    std::lock_guard hold(guard);
    auto it = jobs.find(id);
    if (closed || it == jobs.end() || it->second.job->canceled) return;
    auto& other = it->second.job->other;
    if (!other || other->ready.load()) return;
    other->valid=valid;
    other->addresses = std::move(addresses);
    other->ready.store(true);
    // A completion before submit() will be observed on the first dial.
    if (auto worker = it->second.worker.lock()) worker->signal();
}

void Engine::forget(int64_t id) {
    std::lock_guard hold(guard);
    jobs.erase(id);
}

void Engine::cancel(int64_t id) {
    std::lock_guard hold(guard);
    if(closed) return;
    auto it=jobs.find(id);
    if(it==jobs.end()) return;
    it->second.job->canceled=true;
    if(auto w=it->second.worker.lock()) w->signal();
}

void Engine::close(JNIEnv* env) {
    std::vector<std::shared_ptr<Worker>> all;
    {
        std::lock_guard hold(guard);
        if(closed) return;
        closed=true;
        for(auto& [_,state]:jobs) state.job->canceled=true;
        all.swap(pool);
    }
    for(auto& worker:all) worker->stop();
    all.clear();
    {
        std::unique_lock hold(guard);
        workersExited.wait(hold,[&]{return retiringBatches==0;});
    }
    env->DeleteGlobalRef(trust);
}
}
