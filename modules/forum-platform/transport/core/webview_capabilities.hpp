#pragma once

#include <cstddef>
#include <cstdint>

namespace yt::webview {
// Zero preserves the unobserved defaults, including the current ALPS code
// point and the hybrid group in both supported_groups and key_share.
constexpr int kMlDsa = 1;
constexpr int kEchGrease = 2;
constexpr int kNoSignatureGrease = 4;
constexpr int kLegacyAlps = 8;
constexpr int kNoAlps = 16;
constexpr int kNoHybridGroup = 32;
constexpr int kHybridGroupOnly = 64;
constexpr int kClientHelloPadding = 128;
// Only used during local observation. Never a connection option or cache entry.
constexpr int kNeedsPaddingSample = 256;
constexpr int kAlpsMask = kLegacyAlps | kNoAlps;
constexpr int kGroupMask = kNoHybridGroup | kHybridGroupOnly;
constexpr int kKnownMask = kMlDsa | kEchGrease | kNoSignatureGrease | kAlpsMask | kGroupMask |
                          kClientHelloPadding;

constexpr bool isKnown(int options) {
    return !(options & ~kKnownMask) && (options & kAlpsMask) != kAlpsMask &&
           (options & kGroupMask) != kGroupMask;
}

// RFC 7685, section 4. Count the handshake header but not the TLS record
// header. BoringSSL keeps the final extension non-empty even at the boundary.
constexpr size_t kExtensionHeader = 4;
constexpr size_t clientHelloPadding(size_t unpadded) {
    if (unpadded < 256 || unpadded >= 512) return 0;
    const size_t gap = 512 - unpadded;
    return gap > kExtensionHeader ? gap - kExtensionHeader : 1;
}

// Byte counts include the extension headers. A long random ECH offer may
// hide the policy. If even removing it leaves a large hello, no retry helps.
constexpr int paddingObservation(size_t hello, size_t padding, size_t ech) {
    if (padding > hello || ech > hello - padding) return -1;
    const size_t expected = clientHelloPadding(hello - padding);
    if (padding != 0) {
        return expected != 0 && padding == kExtensionHeader + expected ? kClientHelloPadding : -1;
    }
    return hello >= 512 && hello - ech < 512 ? kNeedsPaddingSample : 0;
}

// RFC 8701 reserves 0x0a0a, 0x1a1a, ..., 0xfafa.
constexpr bool isGrease(uint16_t value) {
    return (value & 0xf) == 0xa && (value >> 8) == (value & 0xff);
}
static_assert(isGrease(0x0a0a) && isGrease(0xfafa));
static_assert(!isGrease(0x0a1a) && !isGrease(0x0403));
}  // namespace yt::webview
