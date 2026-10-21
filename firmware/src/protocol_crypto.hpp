#pragma once

#include <cstddef>
#include <cstdint>

namespace codex::firmware {

int controlGcmEncrypt(const std::uint8_t* key, const std::uint8_t* nonce,
    const std::uint8_t* aad, std::size_t aad_bytes, const std::uint8_t* input,
    std::size_t bytes, std::uint8_t* output, std::uint8_t* tag);
int controlGcmDecrypt(const std::uint8_t* key, const std::uint8_t* nonce,
    const std::uint8_t* aad, std::size_t aad_bytes, const std::uint8_t* input,
    std::size_t bytes, std::uint8_t* output, const std::uint8_t* tag);
bool protocolCryptoSelfTest();
std::uint32_t protocolPollingAesBlocks();

}  // namespace codex::firmware
