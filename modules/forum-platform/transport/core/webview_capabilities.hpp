#pragma once

#include <cstdint>

namespace yt::webview {
// Zero is the fallback before the provider has been observed. Suppress the
// signature slot only on explicit evidence, independently of ECH and ML-DSA.
constexpr int kMlDsa = 1;
constexpr int kEchGrease = 2;
constexpr int kNoSignatureGrease = 4;
constexpr int kKnownMask = kMlDsa | kEchGrease | kNoSignatureGrease;

// RFC 8701 reserves 0x0a0a, 0x1a1a, ..., 0xfafa.
constexpr bool isGrease(uint16_t value) {
    return (value & 0xf) == 0xa && (value >> 8) == (value & 0xff);
}
static_assert(isGrease(0x0a0a) && isGrease(0xfafa));
static_assert(!isGrease(0x0a1a) && !isGrease(0x0403));
}  // namespace yt::webview
