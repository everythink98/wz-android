#include "protocol.hpp"

#include <boost/asio/buffer.hpp>
#include <boost/beast/core/flat_buffer.hpp>
#include <boost/beast/core/string.hpp>
#include <boost/beast/http/buffer_body.hpp>
#include <boost/beast/http/empty_body.hpp>
#include <boost/beast/http/parser.hpp>
#include <boost/beast/http/serializer.hpp>

#include <algorithm>
#include <array>
#include <charconv>
#include <optional>
#include <stdexcept>

namespace yt {
namespace {
namespace http = boost::beast::http;
namespace asio = boost::asio;

constexpr size_t window = 16 * 1024;
constexpr size_t headerLimit = 64 * 1024;
constexpr unsigned maxInformational = 16;

struct Transaction {
    Stream stream;
    // Beast emits just the head. The body is read incrementally from the pipe.
    http::request<http::empty_body> request;
    std::optional<http::request_serializer<http::empty_body>> head;
    int64_t remaining;
    std::optional<http::response_parser<http::buffer_body>> response;
    boost::beast::flat_buffer pending{headerLimit + window};
    unsigned informational = 0;

    explicit Transaction(Stream s) : stream(std::move(s)), remaining(stream->length) {
        request.version(11);
        request.method_string(stream->method);
        request.target(stream->path);
        request.set(http::field::host, stream->authority);
        for (const auto& [name, value] : stream->requestHeaders) request.insert(name, value);
        if (remaining >= 0) request.content_length(static_cast<uint64_t>(remaining));
        else if (remaining == unknownLength) request.chunked(true);
        resetResponse();
    }

    void resetResponse() {
        response.emplace();
        response->header_limit(headerLimit);
        // Body storage is bounded by the exchange pipe, independent of total size.
        response->body_limit(boost::none);
        response->skip(stream->method == "HEAD");
    }
};

class H1 final : public Protocol {
    std::unique_ptr<Transaction> active;
    bool closing = false;
    std::array<uint8_t, window> wire;
    std::array<uint8_t, window> decoded;

    void complete(const std::string& error = {}) {
        if (!error.empty()) closing = true;
        auto stream = std::move(active->stream);
        active.reset();
        stream->finish(error);
    }

    void onHeader() {
        auto& t = *active;
        auto& parser = *t.response;
        const auto& message = parser.get();
        const unsigned status = message.result_int();
        if (status < 100 || status > 599 || status == 101) return complete("H1_STATUS");
        if (!parser.keep_alive()) closing = true;
        if (status < 200) {
            if (++t.informational > maxInformational) return complete("H1_INFORMATIONAL_LIMIT");
            t.resetResponse();
            return;
        }

        // Preserve an early rejection, but never report a successful write
        // when some request bytes have not even reached the TLS writer.
        if (!t.head->is_header_done() || t.remaining > 0 || t.remaining == unknownLength || t.stream->writePending) {
            if (status < 300) return complete("H1_UPLOAD_INCOMPLETE");
            closing = true;
        }
        Headers fields;
        for (const auto& field : message.base()) {
            if (field.name() == http::field::transfer_encoding &&
                (message.version() != 11 || !boost::beast::iequals(field.value(), "chunked"))) {
                return complete("H1_TRANSFER_ENCODING");
            }
            std::string name(field.name_string());
            for (char& c : name) {
                if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
            }
            fields.emplace_back(std::move(name), field.value());
        }
        if (!t.stream->headers(static_cast<int>(status), std::move(fields))) {
            return complete("H1_HEADERS_REJECTED");
        }
        ++responseProgress;
        // Stop at the head first, then coalesce small chunks in one body callback.
        parser.eager(true);
    }

    void eof() {
        closing = true;
        auto& parser = *active->response;
        if (!parser.is_header_done()) return complete("H1_INCOMPLETE");
        boost::system::error_code ec;
        parser.put_eof(ec);
        complete(ec || !parser.is_done() ? "H1_INCOMPLETE" : "");
    }

public:
    size_t capacity() const override { return !closing && !active ? 1 : 0; }
    bool draining() const override { return closing; }

    void submit(Stream stream) override {
        if (!capacity()) throw std::logic_error("H1_BUSY");
        if (!stream || stream->length < unknownLength || stream->method == "CONNECT") {
            throw std::invalid_argument("H1_REQUEST");
        }
        active = std::make_unique<Transaction>(std::move(stream));
    }

    void cancel(const Stream& stream, CancelReason) override {
        if (active && active->stream == stream) {
            closing = true;
            active.reset();
        }
    }

    void pump() override {} // TLS reads are gated by the exchange pipe externally.

    Output output() override {
        if (!active || active->response->is_header_done()) return {};
        auto& t = *active;
        if (!t.head) {
            t.head.emplace(t.request);
            t.head->split(true);
            t.head->limit(wire.size());
            t.stream->markSent();
        }
        if (!t.head->is_header_done()) {
            boost::system::error_code ec;
            size_t count = 0;
            t.head->next(ec, [&](boost::system::error_code&, const auto& buffers) {
                count = asio::buffer_copy(asio::buffer(wire), buffers);
            });
            if (ec || count == 0) {
                complete("H1_SERIALIZE");
                return {};
            }
            t.head->consume(count);
            return {{wire.data(), count}, t.stream, t.head->is_header_done()};
        }
        if (t.remaining == unknownLength) {
            // Leave room for the hex length, two CRLFs and a single bounded chunk.
            constexpr size_t prefix = 10, limit = window - prefix - 2;
            const int n = t.stream->readUpload(wire.data() + prefix, limit);
            if (n == -2) return {};
            if (n < 0 || static_cast<size_t>(n) > limit) {
                complete("H1_UPLOAD");
                return {};
            }
            if (!n) {
                t.remaining = 0;
                std::copy_n("0\r\n\r\n", 5, wire.begin());
                return {{wire.data(), 5}, t.stream};
            }
            char digits[prefix - 2];
            const auto end = std::to_chars(digits, digits + sizeof digits, n, 16).ptr;
            const size_t start = prefix - 2 - static_cast<size_t>(end - digits);
            std::copy(digits, end, wire.begin() + start);
            wire[prefix - 2] = wire[prefix + n] = '\r';
            wire[prefix - 1] = wire[prefix + n + 1] = '\n';
            return {{wire.data() + start, prefix + n + 2 - start}, t.stream};
        }
        if (t.remaining <= 0) return {};
        const auto limit = static_cast<size_t>(std::min<int64_t>(window, t.remaining));
        const int n = t.stream->readUpload(wire.data(), limit);
        if (n == -2) return {};
        if (n <= 0 || static_cast<size_t>(n) > limit) {
            complete(n == 0 ? "H1_UPLOAD_INCOMPLETE" : "H1_UPLOAD");
            return {};
        }
        t.remaining -= n;
        return {{wire.data(), static_cast<size_t>(n)}, t.stream};
    }

    void receive(std::span<const uint8_t> bytes) override {
        if (!active) {
            closing = true;
            return;
        }
        if (bytes.empty()) return eof();
        if (!active->head) return complete("H1_UNSOLICITED");
        auto& t = *active;
        while (!bytes.empty()) {
            const size_t n = std::min(bytes.size(), window);
            if (t.pending.size() > headerLimit) return complete("H1_HEADER_LIMIT");
            t.pending.commit(asio::buffer_copy(t.pending.prepare(n), asio::buffer(bytes.data(), n)));
            bytes = bytes.subspan(n);
            while (t.pending.size()) {
                auto& parser = *t.response;
                const bool readingHead = !parser.is_header_done();
                auto& body = parser.get().body();
                body.data = decoded.data();
                body.size = decoded.size();
                boost::system::error_code ec;
                const size_t consumed = parser.put(t.pending.data(), ec);
                t.pending.consume(consumed);
                if (ec && ec != http::error::need_more && ec != http::error::need_buffer) {
                    return complete(ec == http::error::header_limit ? "H1_HEADER_LIMIT" : "H1_PARSE");
                }
                const size_t delivered = decoded.size() - body.size;
                if (delivered && !t.stream->body({decoded.data(), delivered})) {
                    return complete("H1_BODY_REJECTED");
                }
                if (delivered) ++responseProgress;
                if (ec == http::error::need_more) break;
                if (!consumed) return complete("H1_PARSE");
                if (readingHead && parser.is_header_done()) {
                    onHeader();
                    if (!active) return;
                }
                if (t.response->is_done()) {
                    // No pipelining. A suffix cannot belong to another exchange.
                    if (t.pending.size() || !bytes.empty()) return complete("H1_TRAILING_DATA");
                    return complete();
                }
            }
        }
    }
};
} // namespace

std::unique_ptr<Protocol> makeH1() { return std::make_unique<H1>(); }
} // namespace yt
