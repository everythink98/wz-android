#pragma once
#include <cstdint>
#include <functional>
#include <vector>

namespace yt {
using Bytes = std::vector<uint8_t>;
struct DialResult {
    int fd;
    const Bytes* address; // Borrowed from the caller's immutable address list.
};

// The other family can finish once while TCP is pending. A null result
// means pending, an empty batch means finished without more addresses.
// Both batches remain immutable for the lifetime of the owning exchange.
using AddressUpdate = std::function<const std::vector<Bytes>*()>;

// A direct TLS retry may defer a previous winner from this same list.
DialResult dial(const std::vector<Bytes>& addresses, int port, int wakeFd,
                const std::function<int()>& remaining, const Bytes* defer = nullptr,
                const AddressUpdate& update = {});
}  // namespace yt
