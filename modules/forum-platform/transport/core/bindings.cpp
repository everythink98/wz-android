#include "session.hpp"
#include "webview_capabilities.hpp"

#include <algorithm>
#include <limits>
#include <stdexcept>
#include <string_view>

namespace {
using namespace yt;

// The registry lock protects only handle lookup. Never hold it across worker
// shutdown, Java calls or waits. A retired handle cannot name a later engine.
std::mutex registry;
std::unordered_map<jlong, std::shared_ptr<Engine>> engines;
jlong lastEngine = 0;

std::shared_ptr<Engine> lookup(jlong key, bool retire = false) {
    std::lock_guard hold(registry);
    auto it = engines.find(key);
    if (it == engines.end()) return {};
    auto engine = it->second;
    if (retire) engines.erase(it);
    return engine;
}

void require(bool valid, const char* code = "INVALID_REQUEST") {
    if (!valid) throw std::invalid_argument(code);
}

bool alnum(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
}

bool token(std::string_view value) {
    return !value.empty() && std::all_of(value.begin(), value.end(), [](char c) {
        constexpr std::string_view extra = "!#$%&'*+-.^_`|~";
        return alnum(c) || extra.find(c) != std::string_view::npos;
    });
}

void lowercase(std::string& value) {
    for (char& c : value) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
}

// Only encoded ASCII request text crosses this interface. Check UTF-16 code
// units before narrowing so NUL and surrogate pairs cannot turn into wire bytes.
std::string ascii(JNIEnv* env, jstring value, jsize limit, bool allowTab = false) {
    require(value);
    jsize size = env->GetStringLength(value);
    require(size <= limit);
    if (!size) return {};
    std::vector<jchar> chars(size);
    env->GetStringRegion(value, 0, size, chars.data());
    require(!env->ExceptionCheck());
    std::string out;
    out.reserve(size);
    for (jchar c : chars) {
        require((c >= 32 && c <= 126) || (allowTab && c == '\t'));
        out.push_back(static_cast<char>(c));
    }
    return out;
}

Bytes bytes(JNIEnv* env, jbyteArray value, jsize limit) {
    require(value);
    jsize size = env->GetArrayLength(value);
    require(size <= limit);
    Bytes out(size);
    if (size) {
        env->GetByteArrayRegion(value, 0, size, reinterpret_cast<jbyte*>(out.data()));
        require(!env->ExceptionCheck());
    }
    return out;
}

void checkHost(std::string_view host) {
    require(host.find('.') != std::string_view::npos);
    while (true) {
        size_t dot = host.find('.');
        auto label = host.substr(0, dot);
        require(!label.empty() && label.size() <= 63 && label.front() != '-' && label.back() != '-');
        for (char c : label) require(alnum(c) || c == '-');
        if (dot == std::string_view::npos) {
            require(label.find_first_not_of("0123456789") != std::string_view::npos);
            return;
        }
        host.remove_prefix(dot + 1);
    }
}

std::vector<Bytes> readAddresses(JNIEnv* env, jobjectArray addresses) {
    std::vector<Bytes> ips;
    require(addresses);
    jsize count = env->GetArrayLength(addresses);
    require(count > 0 && count <= 256);
    for (jsize i = 0; i < count; ++i) {
        auto item = static_cast<jbyteArray>(env->GetObjectArrayElement(addresses, i));
        auto ip = bytes(env, item, 16);
        env->DeleteLocalRef(item);
        require(ip.size() == 4 || ip.size() == 16);
#if YT_LOCAL_LAB
        require(ip == Bytes{127, 0, 0, 1} ||
                (ip.size() == 16 && ip.back() == 1 &&
                 std::all_of(ip.begin(), ip.end() - 1, [](uint8_t b) { return b == 0; })), "LAB_ROUTE");
#endif
        ips.push_back(std::move(ip));
    }
    return ips;
}

Plan makePlan(JNIEnv* env, jstring host, jint port, jobjectArray addresses,
              jbyteArray config, jstring scope, jint capabilities, jboolean fresh,
              const std::shared_ptr<const Proxy>& proxy) {
    require(port > 0 && port <= 65535 && webview::isKnown(capabilities));
    Plan plan;
    plan.host = ascii(env, host, 253);
    checkHost(plan.host);
    plan.port = port;
    plan.scope = ascii(env, scope, 256);
    require(!plan.scope.empty());
    plan.capabilities = capabilities;
    plan.fresh = fresh == JNI_TRUE;
    if (config) plan.config = bytes(env, config, 65535);
#if YT_LOCAL_LAB
    require(plan.host == "forum-test.localhost" && port >= 47591 && port <= 47599, "LAB_ROUTE");
#endif
    require(!proxy || !config, "PROXY_CONFIG");
    plan.proxy = proxy;
    plan.addresses = readAddresses(env, addresses);
    return plan;
}

void setRequest(JNIEnv* env, Work& job, const Plan& plan, jstring method, jstring path,
                jobjectArray headers, jlong length) {
    constexpr jsize headerLimit = 64 * 1024;
    job.method = ascii(env, method, 64);
    std::string verb = job.method;
    lowercase(verb);
    require(token(job.method) && verb != "connect" && verb != "pri");
    job.path = ascii(env, path, headerLimit);
    require(job.path.starts_with('/') && job.path.find_first_of(" #\\") == std::string::npos);
    job.authority = plan.host;
    if (plan.port != 443) job.authority += ":" + std::to_string(plan.port);
    job.length = length;
    require(headers);
    jsize count = env->GetArrayLength(headers);
    require(count % 2 == 0 && count <= 2048);
    auto field = [&](jsize index, bool value) {
        auto text = static_cast<jstring>(env->GetObjectArrayElement(headers, index));
        auto result = ascii(env, text, headerLimit, value);
        env->DeleteLocalRef(text);
        return result;
    };
    constexpr std::string_view forbidden[] = {
        "host", "expect", "content-length", "connection", "keep-alive", "proxy-connection",
        "proxy-authorization", "proxy-authenticate", "transfer-encoding", "te", "trailer",
        "upgrade", "http2-settings"
    };
    size_t total = job.method.size() + job.authority.size() + job.path.size();
    require(total <= headerLimit, "HEADER_LIMIT");
    for (jsize i = 0; i < count; i += 2) {
        auto name = field(i, false);
        lowercase(name);
        require(token(name) && std::find(std::begin(forbidden), std::end(forbidden), name)
                == std::end(forbidden), "INVALID_HEADER");
        auto value = field(i + 1, true);
        auto whitespace = [](char c) { return c == ' ' || c == '\t'; };
        require(value.empty() || (!whitespace(value.front()) && !whitespace(value.back())), "INVALID_HEADER");
        total += name.size() + value.size() + 32;
        require(total <= headerLimit, "HEADER_LIMIT");
        job.requestHeaders.emplace_back(std::move(name), std::move(value));
    }
}

// Response field values may contain arbitrary obs-text. Map each octet to
// its ISO-8859-1 code point, never feed untrusted bytes to NewStringUTF.
jstring octets(JNIEnv* env, const std::string& value) {
    if (value.empty()) return env->NewStringUTF("");
    std::vector<jchar> chars;
    chars.reserve(value.size());
    for (unsigned char byte : value) chars.push_back(byte);
    return env->NewString(chars.data(), static_cast<jsize>(chars.size()));
}

bool connected(JNIEnv* env, jobject call, jmethodID callback, const Work& job) noexcept try {
    auto type = env->FindClass("java/lang/String");
    if (!type) return false;
    auto headers = env->NewObjectArray(static_cast<jsize>(job.fields.size() * 2), type, nullptr);
    if (!headers) return false;
    jsize index = 0;
    for (const auto& [name, value] : job.fields) {
        for (const auto* field : {&name, &value}) {
            auto text = octets(env, *field);
            if (!text) return false;
            env->SetObjectArrayElement(headers, index++, text);
            env->DeleteLocalRef(text);
            if (env->ExceptionCheck()) return false;
        }
    }
    auto protocol = octets(env, job.protocol);
    if (!protocol) return false;
    auto ech = octets(env, job.ech);
    if (!ech) return false;
    jbyteArray peer = nullptr;
    if (!job.verifiedPeer.empty()) {
        const auto size = static_cast<jsize>(job.verifiedPeer.size());
        peer = env->NewByteArray(size);
        if (!peer) return false;
        env->SetByteArrayRegion(peer, 0, size, reinterpret_cast<const jbyte*>(job.verifiedPeer.data()));
        if (env->ExceptionCheck()) return false;
    }
    env->CallVoidMethod(call, callback, job.status, headers, protocol, ech, static_cast<jboolean>(job.reused), peer);
    return !env->ExceptionCheck();
} catch (...) {
    return false;
}

jstring failure(JNIEnv* env, bool sent, std::string_view code) {
    if (env->ExceptionCheck()) return nullptr;
    char result[99] = {sent ? '1' : '0', ':'};
    if (code.empty() || code.size() > sizeof(result) - 3 ||
        !std::all_of(code.begin(), code.end(), [](char c) { return alnum(c) || c == '_' || c == '-'; })) {
        code = "NATIVE";
    }
    std::copy(code.begin(), code.end(), result + 2);
    return env->NewStringUTF(result);
}

struct Registration {
    Engine& engine;
    int64_t id;
    ~Registration() { engine.forget(id); }
};
} // namespace

static jlong create(JNIEnv* env, std::shared_ptr<const Proxy> proxy) {
    JavaVM* vm = nullptr;
    if (env->GetJavaVM(&vm) != JNI_OK) return 0;
    auto type = env->FindClass("com/yuetan/net/PlatformTrust");
    if (!type) return 0;
    auto trust = static_cast<jclass>(env->NewGlobalRef(type));
    if (!trust) return 0;
    try {
        auto engine = std::make_shared<Engine>(vm, trust, std::move(proxy));
        std::lock_guard hold(registry);
        require(lastEngine < std::numeric_limits<jlong>::max());
        engines.emplace(++lastEngine, std::move(engine));
        return lastEngine;
    } catch (...) {
        env->DeleteGlobalRef(trust);
        return 0;
    }
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_yuetan_net_Transport_createEngine(JNIEnv* env, jclass) {
    return create(env, {});
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_yuetan_net_Transport_createProxyEngine(JNIEnv* env, jclass, jint kind, jint port,
        jbyteArray username, jbyteArray password) try {
    require((kind == 1 || kind == 2) && port >= 1 && port <= 65535);
    auto proxy = std::make_shared<Proxy>();
    proxy->kind = kind == 1 ? ProxyKind::Http : ProxyKind::Socks5;
    proxy->port = port;
    proxy->user = bytes(env, username, kind == 1 ? 1024 : 255);
    proxy->password = bytes(env, password, kind == 1 ? 1024 : 255);
    return create(env, std::move(proxy));
} catch (...) {
    return 0;
}

extern "C" JNIEXPORT void JNICALL
Java_com_yuetan_net_Transport_closeEngine(JNIEnv* env, jclass, jlong key) try {
    if (auto engine = lookup(key, true)) engine->close(env);
} catch (...) {
    if (auto type = env->FindClass("java/lang/IllegalStateException")) env->ThrowNew(type, "ENGINE_CLOSE");
}

extern "C" JNIEXPORT void JNICALL
Java_com_yuetan_net_Transport_stopCall(JNIEnv* env, jclass, jlong key, jlong id) try {
    if (auto engine = lookup(key)) engine->cancel(id);
} catch (...) {
    if (auto type = env->FindClass("java/lang/IllegalStateException")) env->ThrowNew(type, "CALL_CANCEL");
}

extern "C" JNIEXPORT void JNICALL
Java_com_yuetan_net_Transport_finishAddresses(JNIEnv* env, jclass, jlong key, jlong id, jobjectArray batch) try {
    auto engine = lookup(key);
    if (!engine) return;
    std::vector<Bytes> addresses;
    bool valid=batch!=nullptr;
    if (batch && env->GetArrayLength(batch) > 0) {
        // Malformed supplemental input cannot invalidate the primary list
        // or leave the pending dial waiting for an update that never comes.
        try { addresses = readAddresses(env, batch); }
        catch (const std::invalid_argument&) { valid=false; }
    }
    engine->finishAddresses(id, std::move(addresses), valid);
} catch (...) {
    if (auto type = env->FindClass("java/lang/IllegalStateException")) env->ThrowNew(type, "ADDRESS_UPDATE");
}

extern "C" JNIEXPORT jint JNICALL
Java_com_yuetan_net_Transport_idleSetup(JNIEnv* env, jclass, jlong key, jstring host, jint port,
        jobjectArray addresses, jbyteArray config, jstring scope, jint capabilities) try {
    auto engine=lookup(key);
    if(!engine || engine->proxy) return 0;
    return engine->idleSetupMs(makePlan(env,host,port,addresses,config,scope,capabilities,JNI_FALSE,nullptr));
} catch(...) { return 0; }

extern "C" JNIEXPORT jstring JNICALL
Java_com_yuetan_net_Transport_runExchange(JNIEnv* env, jclass, jlong key, jlong id, jstring host,
        jint port, jobjectArray addresses, jbyteArray config, jstring scope, jint capabilities,
        jstring method, jstring path, jobjectArray headers, jlong length, jint timeoutMs, jint idleMs,
        jboolean fresh, jboolean pending, jint uploadFd, jint responseFd, jobject call, jlongArray timing) {
    File upload(uploadFd), response(responseFd == uploadFd ? -1 : responseFd);
    bool submitted = false;
    try {
        require(uploadFd >= -1 && response.fd >= 0 && length >= unknownLength &&
                (length != -1) == (uploadFd >= 0));
        require(timeoutMs > 0 && idleMs > 0);
        auto job = std::make_shared<Work>(std::move(upload), std::move(response), timeoutMs, idleMs);
        auto engine = lookup(key);
        require(engine != nullptr, "ENGINE_CLOSED");
        require(id > 0 && call);
        auto plan = makePlan(env, host, port, addresses, config, scope, capabilities, fresh, engine->proxy);
        if (pending) {
            require(!plan.proxy);
            job->beginResolution(plan);
        }
        setRequest(env, *job, plan, method, path, headers, length);
        auto type = env->GetObjectClass(call);
        require(type);
        auto start = env->GetMethodID(type, "beginExchange", "()Z");
        require(start);
        auto callback = env->GetMethodID(type, "connected",
                "(I[Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Z[B)V");
        require(callback);

        jthrowable error = nullptr;
        bool delivered = true;
        {
            engine->begin(id, job);
            Registration registered{*engine, id};
            jboolean started = env->CallBooleanMethod(call, start);
            if (env->ExceptionCheck()) return nullptr;
            if (!started) return failure(env, false, "CANCELED");
            if(timing) job->timing.emplace(Clock::now());
            engine->submit(id, plan);
            submitted = true;
            std::unique_lock hold(job->lock);
            job->notify.wait(hold, [&] { return job->readyForHeaders(); });
            if(job->timing){
                const auto& t=*job->timing;
                // Transport.Timing reads this once, including pre-header failures.
                const jlong values[]={
                    static_cast<jlong>(t.phase)+1, t.ms(Phase::queue), t.ms(Phase::connect),
                    t.ms(Phase::proxy), t.ms(Phase::tls), t.ms(Phase::send), t.ms(Phase::headers),
                    t.rounds, t.connection, t.ordinal, t.siblings, t.initialRttUs, t.finalRttUs,
                    t.retransmits, t.unacked
                };
                if(env->GetArrayLength(timing)==std::size(values))
                    env->SetLongArrayRegion(timing,0,std::size(values),values);
            }
            if (job->announced) {
                // Headers and connection metadata are immutable after publication.
                // Keep the worker free to drain, cancel or close during Java calls.
                hold.unlock();
                delivered = connected(env, call, callback, *job);
                if (!delivered) {
                    error = env->ExceptionOccurred();
                    if (error) env->ExceptionClear();
                    engine->cancel(id);
                }
                hold.lock();
                job->notify.wait(hold, [&] { return job->terminal; });
            }
        }
        if (error) {
            env->Throw(error);
            return nullptr;
        }
        if (!delivered) return failure(env, job->sent, "HEADERS_BRIDGE");
        return job->failure.empty() ? nullptr : failure(env, job->sent, job->failure);
    } catch (const std::exception& ex) {
        return failure(env, submitted, ex.what());
    } catch (...) {
        return failure(env, submitted, "NATIVE");
    }
}
