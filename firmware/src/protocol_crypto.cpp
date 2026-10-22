#include "protocol_crypto.hpp"

#include <aes/esp_aes.h>
#include <esp32p4/rom/aes.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <mbedtls/aes.h>
#include <mbedtls/gcm.h>
#include <mbedtls/platform_util.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstring>

namespace {

std::atomic<TaskHandle_t> polling_task{nullptr};
std::atomic<std::uint32_t> polling_blocks{0};

class PollingAesScope {
 public:
  PollingAesScope() : previous_(polling_task.exchange(xTaskGetCurrentTaskHandle())) {}
  ~PollingAesScope() { polling_task.store(previous_); }
  PollingAesScope(const PollingAesScope&) = delete;
  PollingAesScope& operator=(const PollingAesScope&) = delete;
 private:
  TaskHandle_t previous_;
};

}  // namespace

extern "C" int __real_esp_aes_crypt_ecb(esp_aes_context*, int,
    const unsigned char*, unsigned char*);

// Only the calling protocol task uses this route while its soft-GCM scope is
// active. TLS and other tasks keep the SDK's normal AES implementation.
extern "C" int __wrap_esp_aes_crypt_ecb(esp_aes_context* context, int mode,
    const unsigned char* input, unsigned char* output) {
  const auto owner = polling_task.load();
  if (owner == nullptr || owner != xTaskGetCurrentTaskHandle()) {
    return __real_esp_aes_crypt_ecb(context, mode, input, output);
  }
  if (context == nullptr || input == nullptr || output == nullptr ||
      context->key_bytes != 32 || mode != MBEDTLS_AES_ENCRYPT) {
    return MBEDTLS_ERR_AES_BAD_INPUT_DATA;
  }
  alignas(16) std::array<std::uint8_t, 16> block_in{}, block_out{};
  std::memcpy(block_in.data(), input, block_in.size());
  // The SDK owns the RCC-protected clock/reset lifecycle. Use ROM only for
  // the key and single-block transform.
  esp_aes_acquire_hardware();
  const auto result = ets_aes_setkey_enc(context->key, AES256);
  if (result == 0) ets_aes_block(block_in.data(), block_out.data());
  esp_aes_release_hardware();
  if (result == 0) {
    std::memcpy(output, block_out.data(), block_out.size());
    polling_blocks.fetch_add(1, std::memory_order_relaxed);
  }
  mbedtls_platform_zeroize(block_in.data(), block_in.size());
  mbedtls_platform_zeroize(block_out.data(), block_out.size());
  return result == 0 ? 0 : MBEDTLS_ERR_AES_BAD_INPUT_DATA;
}

namespace codex::firmware {

int controlGcmEncrypt(const std::uint8_t* key, const std::uint8_t* nonce,
    const std::uint8_t* aad, const std::size_t aad_bytes, const std::uint8_t* input,
    const std::size_t bytes, std::uint8_t* output, std::uint8_t* tag) {
  PollingAesScope scope;
  mbedtls_gcm_context_soft context;
  mbedtls_gcm_init_soft(&context);
  auto result = mbedtls_gcm_setkey_soft(&context, MBEDTLS_CIPHER_ID_AES, key, 256);
  if (result == 0) {
    result = mbedtls_gcm_crypt_and_tag_soft(&context, MBEDTLS_GCM_ENCRYPT,
        bytes, nonce, 12, aad, aad_bytes, input, output, 16, tag);
  }
  mbedtls_gcm_free_soft(&context);
  return result;
}

int controlGcmDecrypt(const std::uint8_t* key, const std::uint8_t* nonce,
    const std::uint8_t* aad, const std::size_t aad_bytes, const std::uint8_t* input,
    const std::size_t bytes, std::uint8_t* output, const std::uint8_t* tag) {
  PollingAesScope scope;
  mbedtls_gcm_context_soft context;
  mbedtls_gcm_init_soft(&context);
  auto result = mbedtls_gcm_setkey_soft(&context, MBEDTLS_CIPHER_ID_AES, key, 256);
  if (result == 0) {
    result = mbedtls_gcm_auth_decrypt_soft(&context, bytes, nonce, 12, aad,
        aad_bytes, tag, 16, input, output);
  }
  mbedtls_gcm_free_soft(&context);
  return result;
}

std::uint32_t protocolPollingAesBlocks() { return polling_blocks.load(); }

bool protocolCryptoSelfTest() {
  static const bool passed = [] {
    // AES-256-GCM zero-key/nonce known answers, plus a partial block with AAD.
    // These fixed public vectors also detect a missing linker wrap on this SDK.
    const auto before = protocolPollingAesBlocks();
    std::array<std::uint8_t, 32> key{};
    std::array<std::uint8_t, 12> nonce{};
    std::array<std::uint8_t, 37> input{}, output{}, plaintext{};
    std::array<std::uint8_t, 16> tag{};
    constexpr std::array<std::uint8_t, 16> zero_cipher{
        0xce,0xa7,0x40,0x3d,0x4d,0x60,0x6b,0x6e,0x07,0x4e,0xc5,0xd3,0xba,0xf3,0x9d,0x18};
    constexpr std::array<std::uint8_t, 16> zero_tag{
        0xd0,0xd1,0xc8,0xa7,0x99,0x99,0x6b,0xf0,0x26,0x5b,0x98,0xb5,0xd4,0x8a,0xb9,0x19};
    constexpr std::array<std::uint8_t, 16> empty_tag{
        0x53,0x0f,0x8a,0xfb,0xc7,0x45,0x36,0xb9,0xa9,0x63,0xb4,0xf1,0xc4,0xcb,0x73,0x8b};
    if (controlGcmEncrypt(key.data(), nonce.data(), input.data(), 0,
            input.data(), 16, output.data(), tag.data()) != 0 ||
        !std::equal(zero_cipher.begin(), zero_cipher.end(), output.begin()) || tag != zero_tag) return false;
    if (controlGcmEncrypt(key.data(), nonce.data(), input.data(), 0,
            input.data(), 0, output.data(), tag.data()) != 0 || tag != empty_tag) return false;
    for (std::size_t i = 0; i < key.size(); ++i) key[i] = i;
    for (std::size_t i = 0; i < nonce.size(); ++i) nonce[i] = i;
    for (std::size_t i = 0; i < input.size(); ++i) input[i] = i;
    constexpr std::array<std::uint8_t, 37> partial_cipher{
        0x47,0x03,0xd4,0x18,0xc1,0xe0,0xc4,0x1c,0x85,0x48,0x9d,0x80,0xbd,0xe4,0x76,0x62,
        0x93,0xc7,0x95,0x27,0xe4,0x6e,0x49,0x6b,0x20,0x7e,0xff,0x9e,0x01,0x74,0x1e,0xad,
        0x21,0x31,0x8c,0xdf,0x8b};
    constexpr std::array<std::uint8_t, 16> partial_tag{
        0xcb,0xd1,0x43,0x8a,0xd2,0x49,0xba,0xc0,0x7d,0x63,0x9e,0x5f,0x44,0xdd,0x6f,0x20};
    if (controlGcmEncrypt(key.data(), nonce.data(), input.data(), 18,
            input.data(), input.size(), output.data(), tag.data()) != 0 ||
        output != partial_cipher || tag != partial_tag) return false;
    if (controlGcmDecrypt(key.data(), nonce.data(), input.data(), 18,
            output.data(), output.size(), plaintext.data(), tag.data()) != 0 || plaintext != input) return false;
    tag[0] ^= 1;
    if (controlGcmDecrypt(key.data(), nonce.data(), input.data(), 18,
            output.data(), output.size(), plaintext.data(), tag.data()) != MBEDTLS_ERR_GCM_AUTH_FAILED ||
        !std::all_of(plaintext.begin(), plaintext.end(), [](auto value) { return value == 0; })) return false;
    return protocolPollingAesBlocks() > before;
  }();
  return passed;
}

}  // namespace codex::firmware
