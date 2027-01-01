#pragma once
#include <cstdint>
#include <string>
#include <vector>
#include <utility>
#include <memory>
#include <span>

namespace yt {
inline constexpr int64_t unknownLength = -2; // A body that ends at a verified EOF.
inline constexpr uint32_t responseWindow = 6u * 1024u * 1024u;
// Per connection. The engine separately bounds all active requests across routes.
inline constexpr size_t maxStreamsPerConnection = 4;
using Headers = std::vector<std::pair<std::string,std::string>>;
struct Exchange {
    std::string method, authority, path;
    Headers requestHeaders; // lower case, validated. protocol supplies host and content-length
    int64_t length = -1; // -1: absent, >=0: fixed size, unknownLength: streaming
    // The protocol can consume the final bytes before the TLS writer accepts them.
    bool writePending = false;
    bool headersWritten = false;
    virtual ~Exchange() = default;
    // All callbacks run on the owning I/O thread. No callback may block.
    virtual int readUpload(uint8_t* dest, size_t n) noexcept = 0; // >0 bytes, 0 EOF, -1 error, -2 EAGAIN
    virtual bool uploadReady() const noexcept = 0;
    virtual void markSent() noexcept = 0; // conservatively before emitting request headers
    virtual void writeProgress() noexcept = 0; // only after TLS accepts bytes from this request
    virtual bool headers(int status, Headers fields) noexcept = 0; // final headers, keep repeated fields
    virtual bool body(std::span<const uint8_t> bytes) noexcept = 0; // false -> fail this stream
    virtual size_t buffered() const noexcept = 0; // bytes queued but not delivered
    virtual size_t takeConsumed() noexcept = 0; // reset and return bytes delivered
    virtual void finish(const std::string& error) noexcept = 0; // empty = message complete
};
using Stream = std::shared_ptr<Exchange>;
struct Output {
    std::span<const uint8_t> bytes;
    // Empty for connection control frames. A stalled write may outlive cancellation.
    std::weak_ptr<Exchange> owner;
    // A header block can span multiple serializer buffers or CONTINUATION frames.
    bool endsHeaders = false;
};
enum class CancelReason { caller, timeout };
class Protocol {
protected:
    uint64_t responseProgress = 0;
public:
    // Only accepted response headers and non-empty body data prove peer progress.
    uint64_t responses() const { return responseProgress; }
    virtual ~Protocol() = default;
    virtual size_t capacity() const = 0; // remaining requests we can admit, 0 if draining
    virtual bool draining() const = 0; // do not reuse this session
    virtual void submit(Stream request) = 0; // throws before accepting on failure
    // The owner completes the request. The protocol decides whether siblings can restore reuse.
    virtual void cancel(const Stream& request, CancelReason reason = CancelReason::caller) = 0;
    virtual void pump() = 0; // called after pipe progress or before output
    virtual Output output() = 0; // bytes valid until next output(), caller copies
    virtual void receive(std::span<const uint8_t> bytes) = 0; // empty = clean TLS EOF
};
std::unique_ptr<Protocol> makeH1();
std::unique_ptr<Protocol> makeH2();
std::unique_ptr<Protocol> makeH2(std::span<const uint8_t> alps);
}
