#include "protocol.hpp"

#include <nghttp2/nghttp2.h>

#include <algorithm>
#include <array>
#include <stdexcept>
#include <string_view>

namespace yt {
namespace {

constexpr uint32_t headerLimit = 256 * 1024;
constexpr unsigned maxInformational = 16;

void check(int result) {
    if (result < 0) throw std::runtime_error(nghttp2_strerror(result));
}

// nghttp2 coalesces repeated identifiers before checking their values.
// Validate every entry first so a later assignment cannot mask an error.
bool validAlpsSettings(nghttp2_session* session, std::span<const uint8_t> payload) {
    if (payload.size() % 6) return false;
    uint32_t connectEnabled = nghttp2_session_get_remote_settings(session, NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL);
    uint32_t priorities = UINT32_MAX;
    for (; !payload.empty(); payload = payload.subspan(6)) {
        const int32_t id = (payload[0] << 8) | payload[1];
        const uint32_t value = (uint32_t{payload[2]} << 24) | (uint32_t{payload[3]} << 16) |
                               (uint32_t{payload[4]} << 8) | payload[5];
        const nghttp2_settings_entry entry{id, value};
        uint8_t encoded[6];
        if (nghttp2_pack_settings_payload2(encoded, sizeof(encoded), &entry, 1) != 6) return false;
        if (id == NGHTTP2_SETTINGS_ENABLE_PUSH && value) return false;
        if (id == NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL) {
            if (value < connectEnabled) return false;
            connectEnabled = value;
        }
        if (id == NGHTTP2_SETTINGS_NO_RFC7540_PRIORITIES) {
            if (priorities != UINT32_MAX && priorities != value) return false;
            priorities = value;
        }
    }
    return true;
}

nghttp2_nv field(std::string_view name, std::string_view value) {
    const bool sensitive = name == "cookie" || name == "authorization" || name == "proxy-authorization";
    // submit_request2 copies both strings before returning.
    return {reinterpret_cast<uint8_t*>(const_cast<char*>(name.data())),
            reinterpret_cast<uint8_t*>(const_cast<char*>(value.data())),
            name.size(), value.size(),
            static_cast<uint8_t>(sensitive ? NGHTTP2_NV_FLAG_NO_INDEX : NGHTTP2_NV_FLAG_NONE)};
}

struct Channel {
    int32_t id = 0;
    Stream request;
    enum class Upload { queued, sending, deferred } upload = Upload::queued;
    int64_t remaining = 0; // bytes left at the producer, independent of pending TLS output
    enum class Response { headers, body, complete } response = Response::headers;
    uint64_t lastResponse = 0;
    int status = 0;
    unsigned informational = 0;
    Headers fields;

    bool rejectedUpload() const noexcept {
        return response == Response::body && status >= 300 && remaining != 0;
    }

    void finish(const std::string& error) noexcept {
        auto target = std::move(request);
        *this = {};
        target->finish(error);
    }

    int reset(nghttp2_session* session, const std::string& error) noexcept {
        const int result = nghttp2_submit_rst_stream(session, NGHTTP2_FLAG_NONE, id, NGHTTP2_CANCEL);
        finish(error);
        return result < 0 ? NGHTTP2_ERR_CALLBACK_FAILURE : 0;
    }
};

class H2 final : public Protocol {
    std::unique_ptr<nghttp2_session, decltype(&nghttp2_session_del)> session{nullptr, nghttp2_session_del};
    // Index callbacks by stream ID, so a late close after cancellation cannot touch a reused slot.
    std::array<Channel, maxStreamsPerConnection> channels{};
    // nghttp2 calls beforeSend once for a HEADERS block, including any
    // CONTINUATION chunks. The next non-DATA frame replaces this ID.
    int32_t outputStream = 0;
    enum class State { open, unconfirmed, retiring, closed } state = State::open;
    size_t alpsAcks = 0;

    void responded(Channel& ch) {
        ch.lastResponse = ++responseProgress;
        if (state == State::unconfirmed) state = State::open;
    }

    // ALPS SETTINGS replace the server preface and are already acknowledged
    // (draft-vvv-httpbis-alps section 3). Only SETTINGS enter the decoder.
    // At this point the outbound queue contains just their automatic ACKs.
    void applyAlps(std::span<const uint8_t> bytes) {
        while (!bytes.empty()) {
            if (bytes.size() < 9) throw std::runtime_error("TLS_ALPS");
            const size_t len = (size_t{bytes[0]} << 16) | (size_t{bytes[1]} << 8) | bytes[2];
            if (len > 16384 || len > bytes.size() - 9) throw std::runtime_error("TLS_ALPS");
            if (bytes[3] == NGHTTP2_SETTINGS) {
                auto* s = session.get();
                if ((bytes[4] & NGHTTP2_FLAG_ACK) || !validAlpsSettings(s, bytes.subspan(9, len)) ||
                    nghttp2_session_mem_recv2(s, bytes.data(), len + 9) != static_cast<nghttp2_ssize>(len + 9) ||
                    !nghttp2_session_check_request_allowed(s) ||
                    nghttp2_session_get_outbound_queue_size(s) != alpsAcks + 1)
                    throw std::runtime_error("TLS_ALPS");
                ++alpsAcks;
            } else if (bytes[3] <= NGHTTP2_CONTINUATION) {
                throw std::runtime_error("TLS_ALPS");
            }
            bytes = bytes.subspan(len + 9);
        }
    }

    Channel* find(int32_t id) noexcept {
        for (auto& ch : channels) if (ch.id == id) return &ch;
        return nullptr;
    }

    static int beforeSend(nghttp2_session*, const nghttp2_frame* frame, void* ctx) noexcept {
        auto& self = *static_cast<H2*>(ctx);
        self.outputStream = 0;
        if (self.alpsAcks && frame->hd.type == NGHTTP2_SETTINGS && (frame->hd.flags & NGHTTP2_FLAG_ACK)) {
            --self.alpsAcks;
            return NGHTTP2_ERR_CANCEL;
        }
        if (frame->hd.type != NGHTTP2_HEADERS) return 0;
        auto* ch = self.find(frame->hd.stream_id);
        if (!ch) return NGHTTP2_ERR_CANCEL;
        ch->upload = Channel::Upload::sending;
        ch->lastResponse = self.responseProgress;
        ch->request->markSent();
        self.outputStream = ch->id;
        return 0;
    }

    static nghttp2_ssize read(nghttp2_session*, int32_t id, uint8_t* dest, size_t size,
                              uint32_t* flags, nghttp2_data_source*, void* ctx) noexcept try {
        auto& self = *static_cast<H2*>(ctx);
        auto* ch = self.find(id);
        if (!ch) return NGHTTP2_ERR_TEMPORAL_CALLBACK_FAILURE;
        if (ch->rejectedUpload()) return NGHTTP2_ERR_DEFERRED;
        const bool streaming = ch->remaining == unknownLength;
        const size_t limit = streaming ? size : std::min(size, static_cast<size_t>(ch->remaining));
        const int n = ch->request->readUpload(dest, limit);
        if (n == -2) {
            ch->upload = Channel::Upload::deferred;
            return NGHTTP2_ERR_DEFERRED;
        }
        if (n < 0 || static_cast<size_t>(n) > limit || (n == 0 && !streaming)) {
            ch->finish(n == 0 ? "H2_UPLOAD_INCOMPLETE" : "H2_UPLOAD");
            return NGHTTP2_ERR_TEMPORAL_CALLBACK_FAILURE;
        }
        if (n == 0) ch->remaining = 0;
        else if (!streaming) ch->remaining -= n;
        if (!ch->remaining) *flags |= NGHTTP2_DATA_FLAG_EOF;
        self.outputStream = ch->id;
        return n;
    } catch (...) {
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    }

    static int header(nghttp2_session*, const nghttp2_frame* frame, const uint8_t* name,
                      size_t nl, const uint8_t* value, size_t vl, uint8_t, void* ctx) noexcept try {
        if (frame->hd.type != NGHTTP2_HEADERS) return 0;
        auto* ch = static_cast<H2*>(ctx)->find(frame->hd.stream_id);
        if (!ch) return 0;
        if (ch->response != Channel::Response::headers) return 0; // trailers
        std::string_view key(reinterpret_cast<const char*>(name), nl);
        if (key == ":status" && vl == 3) {
            // nghttp2 validates the status digits and HTTP message framing.
            ch->status = (value[0] - '0') * 100 + (value[1] - '0') * 10 + value[2] - '0';
        } else if (!key.starts_with(':')) {
            ch->fields.emplace_back(key, std::string_view(reinterpret_cast<const char*>(value), vl));
        }
        return 0;
    } catch (...) {
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    }

    static int frameReceived(nghttp2_session* session, const nghttp2_frame* frame, void* ctx) noexcept try {
        auto& self = *static_cast<H2*>(ctx);
        if (frame->hd.type == NGHTTP2_GOAWAY) {
            for (auto& ch : self.channels) {
                if (ch.request && (ch.upload == Channel::Upload::queued || ch.id > frame->goaway.last_stream_id))
                    ch.finish("H2_GOAWAY");
            }
            return 0;
        }
        if (frame->hd.type != NGHTTP2_HEADERS && frame->hd.type != NGHTTP2_DATA) return 0;
        auto* ch = self.find(frame->hd.stream_id);
        if (!ch) return 0;
        if (frame->hd.type == NGHTTP2_HEADERS && ch->response == Channel::Response::headers) {
            if (ch->status < 100 || ch->status > 599) return ch->reset(session, "H2_STATUS");
            if (ch->status < 200) {
                if (++ch->informational > maxInformational) return ch->reset(session, "H2_INFORMATIONAL_LIMIT");
                ch->fields.clear();
                ch->status = 0;
                return 0;
            }
            if (!ch->request->headers(ch->status, std::move(ch->fields)))
                return ch->reset(session, "H2_HEADERS_REJECTED");
            self.responded(*ch);
            ch->response = Channel::Response::body;
        }
        if (frame->hd.flags & NGHTTP2_FLAG_END_STREAM) {
            ch->response = Channel::Response::complete;
            if (ch->remaining != 0 || ch->request->writePending) {
                // An early rejection (e.g. 413) must release a suspended upload.
                return ch->reset(session, ch->status < 300 ? "H2_UPLOAD_INCOMPLETE" : "");
            }
        }
        return 0;
    } catch (...) {
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    }

    static int data(nghttp2_session* session, uint8_t, int32_t id, const uint8_t* bytes,
                    size_t n, void* ctx) noexcept try {
        // Return connection credit immediately. Each stream only regains its own credit in pump().
        if (nghttp2_session_consume_connection(session, n) < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;
        auto& self = *static_cast<H2*>(ctx);
        auto* ch = self.find(id);
        if (!ch) return 0;
        if (ch->response != Channel::Response::body || n > responseWindow ||
            ch->request->buffered() > responseWindow - n || !ch->request->body({bytes, n}))
            return ch->reset(session, "H2_BODY_REJECTED");
        if (n) self.responded(*ch);
        return 0;
    } catch (...) {
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    }

    static int closed(nghttp2_session*, int32_t id, uint32_t error, void* ctx) noexcept try {
        auto* ch = static_cast<H2*>(ctx)->find(id);
        if (!ch) return 0;
        // RST_STREAM(NO_ERROR) can close a truncated response without END_STREAM.
        if (error) ch->finish("H2_RST_" + std::to_string(error));
        else ch->finish(ch->response == Channel::Response::complete ? "" : "H2_INCOMPLETE");
        return 0;
    } catch (...) {
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    }

public:
    explicit H2(std::span<const uint8_t> alps) {
        nghttp2_session_callbacks* callbacks = nullptr;
        check(nghttp2_session_callbacks_new(&callbacks));
        std::unique_ptr<nghttp2_session_callbacks, decltype(&nghttp2_session_callbacks_del)>
            cb(callbacks, nghttp2_session_callbacks_del);
        nghttp2_session_callbacks_set_before_frame_send_callback(callbacks, beforeSend);
        nghttp2_session_callbacks_set_on_header_callback(callbacks, header);
        nghttp2_session_callbacks_set_on_frame_recv_callback(callbacks, frameReceived);
        nghttp2_session_callbacks_set_on_data_chunk_recv_callback(callbacks, data);
        nghttp2_session_callbacks_set_on_stream_close_callback(callbacks, closed);

        nghttp2_option* options = nullptr;
        check(nghttp2_option_new(&options));
        std::unique_ptr<nghttp2_option, decltype(&nghttp2_option_del)> settings(options, nghttp2_option_del);
        nghttp2_option_set_no_auto_window_update(options, 1);
        nghttp2_option_set_max_send_header_block_length(options, headerLimit);
        nghttp2_session* raw = nullptr;
        check(nghttp2_session_client_new2(&raw, callbacks, this, options));
        session.reset(raw);
        applyAlps(alps);
        const nghttp2_settings_entry config[] = {
            {NGHTTP2_SETTINGS_HEADER_TABLE_SIZE, 64 * 1024},
            {NGHTTP2_SETTINGS_ENABLE_PUSH, 0},
            {NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE, responseWindow},
            // nghttp2 1.72 checks the decompressed size before each header callback.
            {NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE, headerLimit}
        };
        check(nghttp2_submit_settings(raw, NGHTTP2_FLAG_NONE, config, std::size(config)));
        check(nghttp2_session_set_local_window_size(raw, NGHTTP2_FLAG_NONE, 0, 15 * 1024 * 1024));
    }

    bool draining() const override {
        if (state == State::retiring || state == State::closed ||
            !nghttp2_session_check_request_allowed(session.get())) return true;
        // Only a remaining stream could still confirm this connection.
        return state == State::unconfirmed && std::none_of(channels.begin(), channels.end(),
            [](const Channel& ch) { return ch.request != nullptr; });
    }

    size_t capacity() const override {
        if (state != State::open || draining()) return 0;
        auto peer = nghttp2_session_get_remote_settings(session.get(), NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS);
        size_t available = std::min<size_t>(peer, channels.size());
        for (const auto& ch : channels) if (ch.request && available) --available;
        return available;
    }

    void submit(Stream request) override {
        if (!capacity()) throw std::logic_error("H2_BUSY");
        if (!request || request->length < unknownLength || request->method == "CONNECT")
            throw std::invalid_argument("H2_REQUEST");
        for (const auto& ch : channels) {
            if (ch.request == request) throw std::invalid_argument("H2_DUPLICATE");
        }
        const auto length = std::to_string(request->length);
        std::vector<nghttp2_nv> headers{field(":method", request->method), field(":authority", request->authority),
                                        field(":scheme", "https"), field(":path", request->path)};
        if (request->length >= 0) headers.push_back(field("content-length", length));
        for (const auto& [key, value] : request->requestHeaders) headers.push_back(field(key, value));
        nghttp2_data_provider2 provider{};
        provider.read_callback = read;
        const int64_t remaining = request->length == -1 ? 0 : request->length;
        const auto id = nghttp2_submit_request2(session.get(), nullptr, headers.data(), headers.size(),
                                                 remaining != 0 ? &provider : nullptr, nullptr);
        check(id);
        auto* ch = find(0);
        ch->id = id;
        ch->remaining = remaining;
        ch->request = std::move(request);
    }

    void cancel(const Stream& request, CancelReason reason) override {
        for (auto& ch : channels) {
            if (ch.request && ch.request == request) {
                if (ch.upload != Channel::Upload::queued && ch.remaining == 0 && !request->buffered() &&
                    ch.lastResponse == responseProgress) {
                    if (reason == CancelReason::timeout) state = State::retiring;
                    // Outer deadlines arrive as caller cancellation. Do not infer a
                    // timeout, but require peer evidence before adding more work to
                    // a connection with a fully written, unanswered read.
                    else if (state == State::open && request->length == -1 && request->headersWritten &&
                             ch.response == Channel::Response::headers)
                        state = State::unconfirmed;
                }
                check(nghttp2_submit_rst_stream(session.get(), NGHTTP2_FLAG_NONE, ch.id, NGHTTP2_CANCEL));
                ch = {};
                return;
            }
        }
    }

    void pump() override {
        for (auto& ch : channels) {
            if (!ch.request) continue;
            if (auto n = ch.request->takeConsumed()) check(nghttp2_session_consume_stream(session.get(), ch.id, n));
            if (ch.upload == Channel::Upload::deferred && !ch.rejectedUpload() && ch.request->uploadReady()) {
                check(nghttp2_session_resume_data(session.get(), ch.id));
                ch.upload = Channel::Upload::sending;
            }
        }
    }

    Output output() override {
        if (state == State::closed) return {};
        const uint8_t* bytes = nullptr;
        const auto n = nghttp2_session_mem_send2(session.get(), &bytes);
        if (n < 0) check(static_cast<int>(n));
        if (!n && !nghttp2_session_want_read(session.get()) && !nghttp2_session_want_write(session.get()))
            receive({});
        Output chunk{{bytes, static_cast<size_t>(n)}, {}};
        if (n && outputStream) {
            if (const auto* ch = find(outputStream)) chunk.owner = ch->request;
            chunk.endsHeaders = n >= 9 && (bytes[3] == NGHTTP2_HEADERS || bytes[3] == NGHTTP2_CONTINUATION) &&
                                (bytes[4] & NGHTTP2_FLAG_END_HEADERS);
        }
        return chunk;
    }

    void receive(std::span<const uint8_t> bytes) override {
        if (bytes.empty()) {
            state = State::closed;
            for (auto& ch : channels) if (ch.request) ch.finish("H2_INCOMPLETE");
            return;
        }
        if (state == State::closed) throw std::runtime_error("H2_CLOSED");
        const auto n = nghttp2_session_mem_recv2(session.get(), bytes.data(), bytes.size());
        if (n < 0) check(static_cast<int>(n));
        if (static_cast<size_t>(n) != bytes.size()) throw std::runtime_error("H2_RECEIVE");
    }
};

} // namespace

std::unique_ptr<Protocol> makeH2() { return makeH2({}); }
std::unique_ptr<Protocol> makeH2(std::span<const uint8_t> alps) { return std::make_unique<H2>(alps); }
} // namespace yt
