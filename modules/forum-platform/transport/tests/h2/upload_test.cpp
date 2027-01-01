#include "protocol.hpp"
#include <nghttp2/nghttp2.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>

namespace {
using namespace yt;

void verify(bool condition, int line) {
    if (condition) return;
    std::fprintf(stderr, "HTTP/2 check failed at line %d\n", line);
    std::exit(1);
}
#define CHECK(expr) verify((expr), __LINE__)

struct Upload : Exchange {
    std::string available, error;
    size_t read = 0;
    int whenEmpty = -2, sent = 0, status = 0, finished = 0;

    explicit Upload(int64_t size) {
        method = "POST";
        authority = "localhost";
        path = "/stream";
        length = size;
    }
    int readUpload(uint8_t* dst, size_t n) noexcept override {
        CHECK(sent == 1 && finished == 0 && n);
        if (read == available.size()) return whenEmpty;
        const auto size = std::min(n, available.size() - read);
        std::memcpy(dst, available.data() + read, size);
        read += size;
        return static_cast<int>(size);
    }
    void markSent() noexcept override { CHECK(++sent == 1); }
    bool uploadReady() const noexcept override { return read < available.size() || whenEmpty != -2; }
    void writeProgress() noexcept override {}
    bool headers(int code, Headers) noexcept override {
        status = code;
        return true;
    }
    bool body(std::span<const uint8_t>) noexcept override { return false; }
    size_t buffered() const noexcept override { return 0; }
    size_t takeConsumed() noexcept override { return 0; }
    void finish(const std::string& reason) noexcept override {
        CHECK(++finished == 1);
        error = reason;
    }
    bool success(int code = 200) const { return finished == 1 && error.empty() && status == code; }
};

struct Received {
    Headers headers;
    std::string data;
    bool ended = false, reset = false;
};

// Exchange real HTTP/2 frames in memory. Each pump stops when neither side has output.
struct Pair {
    std::unique_ptr<Protocol> client = makeH2();
    nghttp2_session* server = nullptr;
    std::map<int32_t, Received> streams;

    Pair() {
        nghttp2_session_callbacks* cb = nullptr;
        CHECK(nghttp2_session_callbacks_new(&cb) == 0);
        nghttp2_session_callbacks_set_on_header_callback(cb,
            [](nghttp2_session*, const nghttp2_frame* frame, const uint8_t* key, size_t kn,
               const uint8_t* value, size_t vn, uint8_t, void* ctx) {
                auto& stream = static_cast<Pair*>(ctx)->streams[frame->hd.stream_id];
                stream.headers.emplace_back(std::string(reinterpret_cast<const char*>(key), kn),
                                            std::string(reinterpret_cast<const char*>(value), vn));
                return 0;
            });
        nghttp2_session_callbacks_set_on_data_chunk_recv_callback(cb,
            [](nghttp2_session*, uint8_t, int32_t id, const uint8_t* data, size_t n, void* ctx) {
                static_cast<Pair*>(ctx)->streams[id].data.append(reinterpret_cast<const char*>(data), n);
                return 0;
            });
        nghttp2_session_callbacks_set_on_frame_recv_callback(cb,
            [](nghttp2_session*, const nghttp2_frame* frame, void* ctx) {
                if (!frame->hd.stream_id) return 0;
                auto& stream = static_cast<Pair*>(ctx)->streams[frame->hd.stream_id];
                if (frame->hd.type == NGHTTP2_RST_STREAM) stream.reset = true;
                if ((frame->hd.type == NGHTTP2_HEADERS || frame->hd.type == NGHTTP2_DATA) &&
                    (frame->hd.flags & NGHTTP2_FLAG_END_STREAM)) stream.ended = true;
                return 0;
            });
        CHECK(nghttp2_session_server_new(&server, cb, this) == 0);
        nghttp2_session_callbacks_del(cb);
        CHECK(nghttp2_submit_settings(server, NGHTTP2_FLAG_NONE, nullptr, 0) == 0);
    }
    ~Pair() { nghttp2_session_del(server); }

    std::shared_ptr<Upload> submit(int64_t length = unknownLength) {
        auto job = std::make_shared<Upload>(length);
        client->submit(job);
        return job;
    }
    void reply(int32_t id, const char* status = "200") {
        uint8_t name[] = ":status";
        uint8_t value[3];
        std::memcpy(value, status, sizeof(value));
        nghttp2_nv field{name, value, sizeof(name) - 1, sizeof(value), NGHTTP2_NV_FLAG_NONE};
        CHECK(nghttp2_submit_response2(server, id, &field, 1, nullptr) == 0);
    }
    void pump() {
        for (unsigned i = 0; i < 1024; ++i) {
            client->pump();
            auto output = client->output();
            auto data = output.bytes;
            if (!data.empty()) {
                CHECK(nghttp2_session_mem_recv2(server, data.data(), data.size()) ==
                      static_cast<nghttp2_ssize>(data.size()));
                if (output.endsHeaders) {
                    auto owner = output.owner.lock();
                    CHECK(owner != nullptr);
                    owner->headersWritten = true;
                }
            }
            const uint8_t* bytes = nullptr;
            const auto n = nghttp2_session_mem_send2(server, &bytes);
            CHECK(n >= 0);
            if (n) client->receive({bytes, static_cast<size_t>(n)});
            else if (data.empty()) return;
        }
        CHECK(false);
    }
};

void stagedBody() {
    Pair pair;
    auto job = pair.submit();
    pair.pump();
    const auto& wire = pair.streams.at(1);
    const Headers expected{{":method", "POST"}, {":authority", "localhost"}, {":scheme", "https"},
                           {":path", "/stream"}};
    CHECK(wire.headers == expected && !wire.ended);

    // The producer cannot prepare part two until the peer receives all of part one.
    job->available.assign(100123, 'a');
    pair.pump();
    CHECK(wire.data == job->available && !wire.ended && !job->finished);
    job->available.append("\0end", 4);
    pair.pump();
    CHECK(wire.data == job->available && !wire.ended);
    job->whenEmpty = 0;
    pair.pump();
    CHECK(wire.ended && !wire.reset && wire.data == job->available);
    pair.reply(1);
    pair.pump();
    CHECK(job->success() && pair.streams.size() == 1);
}

void failedOrCanceledSource() {
    Pair pair;
    auto failed = pair.submit(), canceled = pair.submit(), empty = pair.submit();
    failed->available = "prefix";
    pair.pump();
    CHECK(pair.streams.at(1).data == "prefix" && !pair.streams.at(1).ended);
    failed->whenEmpty = -1;
    pair.client->cancel(canceled);
    empty->whenEmpty = 0;
    pair.pump();
    CHECK(failed->error == "H2_UPLOAD" && pair.streams.at(1).reset && !pair.streams.at(1).ended);
    CHECK(pair.streams.at(3).reset && !pair.streams.at(3).ended && canceled->finished == 0);
    CHECK(pair.streams.at(5).ended && !pair.streams.at(5).reset && pair.streams.at(5).data.empty());
    pair.reply(5);
    pair.pump();
    CHECK(empty->success() && pair.streams.size() == 3);
}

void earlyResponse() {
    Pair pair;
    auto rejected = pair.submit(), incomplete = pair.submit();
    pair.pump();
    pair.reply(1, "413");
    pair.reply(3);
    pair.pump();
    CHECK(rejected->success(413) && incomplete->error == "H2_UPLOAD_INCOMPLETE");
    CHECK(pair.streams.size() == 2 && !pair.streams.at(1).ended && !pair.streams.at(3).ended);
}

void fixedAndAbsentBody() {
    Pair pair;
    auto fixed = pair.submit(3), shortRead = pair.submit(5), zero = pair.submit(0), absent = pair.submit(-1);
    fixed->available = shortRead->available = "abc";
    shortRead->whenEmpty = 0;
    pair.pump();
    const auto& wire = pair.streams.at(1);
    CHECK(wire.data == "abc" && wire.ended && wire.headers.back() == Headers::value_type("content-length", "3"));
    CHECK(shortRead->error == "H2_UPLOAD_INCOMPLETE" && pair.streams.at(3).reset);
    CHECK(pair.streams.at(5).ended && pair.streams.at(5).headers.back() == Headers::value_type("content-length", "0"));
    CHECK(pair.streams.at(7).ended && pair.streams.at(7).headers.size() == 4);
    for (int id : {1, 5, 7}) pair.reply(id);
    pair.pump();
    CHECK(fixed->success() && zero->success() && absent->success());
}
void timeoutWithoutResponseStopsReuse() {
    Pair pair;
    auto warm = pair.submit(-1);
    pair.pump();
    pair.reply(1);
    pair.pump();
    CHECK(warm->success());
    auto stuck = pair.submit(-1), sibling = pair.submit(-1);
    pair.pump();
    CHECK(stuck->sent == 1 && sibling->sent == 1);
    pair.client->cancel(stuck, CancelReason::timeout);
    CHECK(pair.client->draining() && pair.client->capacity() == 0);
    pair.pump();
    pair.reply(5);
    pair.pump();
    CHECK(sibling->success() && pair.streams.at(3).reset && pair.streams.size() == 3);
    CHECK(pair.client->draining() && pair.client->capacity() == 0);
}

void peerProgressPreservesReuse(CancelReason reason) {
    Pair pair;
    auto slow = pair.submit(-1), responding = pair.submit(-1);
    pair.pump();
    pair.reply(3);
    pair.pump();
    CHECK(responding->success());
    pair.client->cancel(slow, reason);
    CHECK(!pair.client->draining());
    auto next = pair.submit(-1);
    pair.pump();
    pair.reply(5);
    pair.pump();
    CHECK(next->success() && pair.streams.at(1).reset && pair.streams.size() == 3);
}

void canceledReadNeedsConfirmation() {
    Pair pair;
    auto silent = pair.submit(-1), sibling = pair.submit(-1);
    pair.pump();
    pair.client->cancel(silent);
    CHECK(!pair.client->draining() && pair.client->capacity() == 0);
    pair.pump();
    pair.reply(3);
    pair.pump();
    CHECK(sibling->success() && pair.streams.at(1).reset && pair.client->capacity() > 0);
    auto next = pair.submit(-1);
    pair.pump();
    pair.reply(5);
    pair.pump();
    CHECK(next->success() && pair.streams.size() == 3);
}

void localStallsDoNotRetireTheConnection() {
    Pair pair;
    auto canceled = pair.submit(-1);
    pair.client->cancel(canceled); // before handing request headers to TLS
    auto deferred = pair.submit();
    pair.pump();
    pair.client->cancel(deferred, CancelReason::timeout);
    CHECK(!pair.client->draining());
    auto queued = pair.submit(-1);
    pair.client->cancel(queued, CancelReason::timeout);
    CHECK(!pair.client->draining() && queued->sent == 0);
}

void interruptedHeaderBlock(CancelReason reason) {
    Pair pair;
    auto sibling=pair.submit(-1);
    pair.pump();
    auto large=std::make_shared<Upload>(-1);
    large->requestHeaders.emplace_back("x-large",std::string(32000,'~'));
    pair.client->submit(large);
    auto send=[&](std::span<const uint8_t> part) {
        CHECK(nghttp2_session_mem_recv2(pair.server,part.data(),part.size())==
              static_cast<nghttp2_ssize>(part.size()));
    };
    auto header=pair.client->output();
    CHECK(header.bytes.size()>9 && header.bytes[3]==NGHTTP2_HEADERS && !header.endsHeaders);
    send(header.bytes);
    auto continuation=pair.client->output();
    CHECK(continuation.bytes.size()>9 && continuation.bytes[3]==NGHTTP2_CONTINUATION);
    send(continuation.bytes.first(1));
    large->writePending=true;
    pair.client->cancel(large,reason);
    send(continuation.bytes.subspan(1));
    // Finish the current header block before any RST or sibling control frame.
    while(!continuation.endsHeaders) {
        continuation=pair.client->output();
        CHECK(continuation.bytes.size()>9 && continuation.bytes[3]==NGHTTP2_CONTINUATION);
        send(continuation.bytes);
    }
    pair.reply(1);
    pair.pump();
    CHECK(sibling->success() && sibling->sent==1 && large->sent==1);
    CHECK(pair.streams.size()==2 && pair.streams.at(3).reset);
    CHECK(pair.streams.at(3).headers.back()==large->requestHeaders.front());
    CHECK(pair.streams.at(1).headers.size()==4);
}
} // namespace

int main() {
    stagedBody();
    failedOrCanceledSource();
    earlyResponse();
    fixedAndAbsentBody();
    timeoutWithoutResponseStopsReuse();
    peerProgressPreservesReuse(CancelReason::timeout);
    peerProgressPreservesReuse(CancelReason::caller);
    canceledReadNeedsConfirmation();
    localStallsDoNotRetireTheConnection();
    interruptedHeaderBlock(CancelReason::caller);
    interruptedHeaderBlock(CancelReason::timeout);
    return 0;
}
