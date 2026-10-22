#include "loop_health.hpp"

#include <esp_attr.h>
#include <esp_rom_sys.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include <sdkconfig.h>
#include <soc/soc.h>

namespace codex::firmware {
namespace {

constexpr std::uint32_t kBreadcrumbMagic = 0x43444c31;

struct LoopBreadcrumb {
  std::uint32_t magic;
  std::uint32_t stage;
  std::uint32_t inverse;
};

RTC_NOINIT_ATTR volatile LoopBreadcrumb breadcrumb;
std::uint32_t reset_reason = 0;
std::uint32_t raw_reset_reason = 0;
std::uint32_t previous_stage = 0;
std::uint32_t watchdog_state = 0;

constexpr std::uint32_t kWatchdogIdleCoreMask =
#if defined(CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU0) && CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU0
    (1U << 0U) |
#endif
#if defined(CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1) && CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1
    (1U << 1U) |
#endif
    0U;

constexpr bool kWatchdogPanic =
#if defined(CONFIG_ESP_TASK_WDT_PANIC) && CONFIG_ESP_TASK_WDT_PANIC
    true;
#else
    false;
#endif

bool retainsBreadcrumb(const esp_reset_reason_t reason) {
  switch (reason) {
    case ESP_RST_SW:
    case ESP_RST_PANIC:
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT:
      return true;
    default:
      return false;
  }
}

}  // namespace

void beginLoopHealth() {
  const auto reason = esp_reset_reason();
  reset_reason = static_cast<std::uint32_t>(reason);
  raw_reset_reason = static_cast<std::uint32_t>(esp_rom_get_reset_reason(PRO_CPU_NUM));
  previous_stage = 0;
  watchdog_state = 0;
  const auto stage = breadcrumb.stage;
  if (retainsBreadcrumb(reason) && breadcrumb.magic == kBreadcrumbMagic &&
      breadcrumb.inverse == ~stage &&
      stage >= static_cast<std::uint32_t>(LoopStage::Setup) &&
      stage <= static_cast<std::uint32_t>(LoopStage::Idle)) {
    previous_stage = stage;
  }
  setLoopStage(LoopStage::Setup);
}

void startLoopWatchdog() {
  const esp_task_wdt_config_t config{
      kLoopWatchdogTimeoutMs, kWatchdogIdleCoreMask, kWatchdogPanic};
  watchdog_state = 2;
  if (esp_task_wdt_reconfigure(&config) != ESP_OK) return;
  if (esp_task_wdt_add(nullptr) != ESP_OK) return;
  watchdog_state = 1;
}

void setLoopStage(const LoopStage stage) {
  // Invalidate first so a reset between stores cannot report a torn record.
  breadcrumb.magic = 0;
  breadcrumb.stage = static_cast<std::uint32_t>(stage);
  breadcrumb.inverse = ~static_cast<std::uint32_t>(stage);
  breadcrumb.magic = kBreadcrumbMagic;
}

void completeLoopHealth() {
  setLoopStage(LoopStage::Idle);
  if (watchdog_state == 1 && esp_task_wdt_reset() != ESP_OK) {
    watchdog_state = 2;
  }
}

std::uint32_t loopResetReason() { return reset_reason; }
std::uint32_t loopRawResetReason() { return raw_reset_reason; }
std::uint32_t previousLoopStage() { return previous_stage; }
std::uint32_t loopWatchdogState() { return watchdog_state; }

}  // namespace codex::firmware
