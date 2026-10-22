import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const firmwareSource = fileURLToPath(new URL("../firmware/src/", import.meta.url));

const headers = {
  "soc/soc.h": "#pragma once\n#define PRO_CPU_NUM 0\n",
  "esp_rom_sys.h": "#pragma once\nextern \"C\" int esp_rom_get_reset_reason(int);\n",
  "esp_attr.h": "#pragma once\n#define RTC_NOINIT_ATTR\n",
  "esp_system.h": `#pragma once
enum esp_reset_reason_t {
  ESP_RST_UNKNOWN, ESP_RST_POWERON, ESP_RST_EXT, ESP_RST_SW, ESP_RST_PANIC,
  ESP_RST_INT_WDT, ESP_RST_TASK_WDT, ESP_RST_WDT, ESP_RST_DEEPSLEEP,
  ESP_RST_BROWNOUT, ESP_RST_SDIO, ESP_RST_USB, ESP_RST_JTAG, ESP_RST_EFUSE,
  ESP_RST_PWR_GLITCH, ESP_RST_CPU_LOCKUP,
};
extern "C" esp_reset_reason_t esp_reset_reason();
`,
  "esp_task_wdt.h": `#pragma once
#include <cstdint>
using esp_err_t = int;
using TaskHandle_t = void*;
constexpr esp_err_t ESP_OK = 0;
struct esp_task_wdt_config_t {
  std::uint32_t timeout_ms;
  std::uint32_t idle_core_mask;
  bool trigger_panic;
};
extern "C" esp_err_t esp_task_wdt_reconfigure(const esp_task_wdt_config_t*);
extern "C" esp_err_t esp_task_wdt_add(TaskHandle_t);
extern "C" esp_err_t esp_task_wdt_reset();
`,
  "sdkconfig.h": `#pragma once
#if defined(TEST_ALTERNATE_SDK_CONFIG)
#define CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1 1
#else
#define CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU0 1
#define CONFIG_ESP_TASK_WDT_PANIC 1
#endif
`,
};

// Include the production translation unit so corruption tests can alter its
// private RTC record without adding a firmware test hook or copying the logic.
const harness = `#include "loop_health.cpp"
#include <array>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

namespace fixture {
esp_reset_reason_t reason = ESP_RST_POWERON;
int raw_reason = 1;
int configure_result = ESP_OK;
int subscribe_result = ESP_OK;
int feed_result = ESP_OK;
esp_task_wdt_config_t configuration{};
std::vector<std::string> calls;
int feeds = 0;
}

void check(bool condition, const char* message) {
  if (!condition) {
    std::cerr << message << '\\n';
    std::exit(1);
  }
}

extern "C" esp_reset_reason_t esp_reset_reason() { return fixture::reason; }
extern "C" int esp_rom_get_reset_reason(int cpu) {
  check(cpu == 0, "raw reset reason must be read from the primary CPU");
  return fixture::raw_reason;
}
extern "C" esp_err_t esp_task_wdt_reconfigure(const esp_task_wdt_config_t* config) {
  fixture::calls.emplace_back("configure");
  fixture::configuration = *config;
  return fixture::configure_result;
}
extern "C" esp_err_t esp_task_wdt_add(TaskHandle_t task) {
  check(task == nullptr, "watchdog must subscribe the calling loop task");
  fixture::calls.emplace_back("subscribe");
  return fixture::subscribe_result;
}
extern "C" esp_err_t esp_task_wdt_reset() {
  fixture::calls.emplace_back("feed");
  ++fixture::feeds;
  return fixture::feed_result;
}

using namespace codex::firmware;

void checkStoredStage(LoopStage stage) {
  check(breadcrumb.magic == kBreadcrumbMagic, "record magic must be valid");
  check(breadcrumb.stage == static_cast<std::uint32_t>(stage), "wrong stored stage");
  check(breadcrumb.inverse == ~breadcrumb.stage, "stage inverse is inconsistent");
}

void coldBoot() {
  check(loopWatchdogState() == 0, "watchdog must initially be unconfigured");
  beginLoopHealth();
  check(loopResetReason() == ESP_RST_POWERON, "reset reason must be reported");
  check(loopRawResetReason() == 1, "raw reset reason must be reported separately");
  check(previousLoopStage() == 0, "cold boot must have no previous stage");
  checkStoredStage(LoopStage::Setup);
  setLoopStage(LoopStage::Usb);
  checkStoredStage(LoopStage::Usb);
  check(previousLoopStage() == 0, "current stage must not overwrite previous boot diagnosis");
  completeLoopHealth();
  checkStoredStage(LoopStage::Idle);
  check(fixture::calls.empty(), "unconfigured loop completion must not call watchdog APIs");
}

void retainedResets() {
  constexpr std::array<esp_reset_reason_t, 5> reasons{
    ESP_RST_SW, ESP_RST_PANIC, ESP_RST_INT_WDT, ESP_RST_TASK_WDT, ESP_RST_WDT};
  for (const auto reason : reasons) {
    for (std::uint32_t stage = 1; stage <= 12; ++stage) {
      setLoopStage(static_cast<LoopStage>(stage));
      fixture::reason = reason;
      fixture::raw_reason = static_cast<int>(stage) + 100;
      beginLoopHealth();
      check(loopRawResetReason() == stage + 100, "raw reset reason must not use the generic mapping");
      check(loopResetReason() == static_cast<std::uint32_t>(reason), "retained reset reason lost");
      check(previousLoopStage() == stage, "retained stage lost across reset");
      checkStoredStage(LoopStage::Setup);
    }
  }
  check(fixture::calls.empty(), "reset diagnosis must not feed or reconfigure watchdog");
}

void untrustedResets() {
  constexpr std::array<esp_reset_reason_t, 6> reasons{
    ESP_RST_UNKNOWN, ESP_RST_POWERON, ESP_RST_EXT, ESP_RST_BROWNOUT,
    ESP_RST_PWR_GLITCH, ESP_RST_EFUSE};
  for (const auto reason : reasons) {
    setLoopStage(LoopStage::Ui);
    fixture::reason = reason;
    beginLoopHealth();
    check(previousLoopStage() == 0, "power or unknown reset must reject even a well-formed stale record");
    check(loopResetReason() == static_cast<std::uint32_t>(reason), "untrusted reset reason lost");
    checkStoredStage(LoopStage::Setup);
  }
}

void corruptRecords() {
  fixture::reason = ESP_RST_TASK_WDT;
  setLoopStage(LoopStage::Ble);
  breadcrumb.magic ^= 1U;
  beginLoopHealth();
  check(previousLoopStage() == 0, "corrupt magic accepted");
  setLoopStage(LoopStage::Ble);
  breadcrumb.inverse ^= 1U;
  beginLoopHealth();
  check(previousLoopStage() == 0, "torn stage/inverse pair accepted");
  for (const std::uint32_t invalid : {0U, 13U, UINT32_MAX}) {
    setLoopStage(LoopStage::Ble);
    breadcrumb.stage = invalid;
    breadcrumb.inverse = ~invalid;
    beginLoopHealth();
    check(previousLoopStage() == 0, "out-of-range stage accepted");
    checkStoredStage(LoopStage::Setup);
  }
}

void successfulWatchdog() {
  beginLoopHealth();
  startLoopWatchdog();
  check(loopWatchdogState() == 1, "successful registration not reported");
  check(fixture::configuration.timeout_ms == 15000, "watchdog timeout must be 15 seconds");
#if defined(TEST_ALTERNATE_SDK_CONFIG)
  check(fixture::configuration.idle_core_mask == 2, "alternate SDK idle mask was changed");
  check(!fixture::configuration.trigger_panic, "alternate SDK panic setting was changed");
#else
  check(fixture::configuration.idle_core_mask == 1, "Tab5 SDK idle mask was changed");
  check(fixture::configuration.trigger_panic, "Tab5 SDK panic setting was changed");
#endif
  check(fixture::calls == std::vector<std::string>({"configure", "subscribe"}),
        "configuration must precede subscription and must not feed");
  for (std::uint32_t stage = 1; stage <= 12; ++stage) {
    setLoopStage(static_cast<LoopStage>(stage));
  }
  check(fixture::feeds == 0, "stage updates must not hide a stalled application loop");
  completeLoopHealth();
  check(fixture::feeds == 1, "a completed loop must feed exactly once");
  checkStoredStage(LoopStage::Idle);
  completeLoopHealth();
  check(fixture::feeds == 2, "subsequent completed loop did not feed");
}

void configureFailure() {
  beginLoopHealth();
  fixture::configure_result = -1;
  startLoopWatchdog();
  check(loopWatchdogState() == 2, "configuration failure must be observable");
  completeLoopHealth();
  check(fixture::calls == std::vector<std::string>({"configure"}),
        "failed configuration must not subscribe or feed");
}

void subscribeFailure() {
  beginLoopHealth();
  fixture::subscribe_result = -1;
  startLoopWatchdog();
  check(loopWatchdogState() == 2, "subscription failure must be observable");
  completeLoopHealth();
  check(fixture::calls == std::vector<std::string>({"configure", "subscribe"}),
        "unsubscribed task must not feed");
}

void feedFailure() {
  beginLoopHealth();
  startLoopWatchdog();
  fixture::feed_result = -1;
  completeLoopHealth();
  check(loopWatchdogState() == 2, "feed failure must be observable");
  check(fixture::feeds == 1, "failed feed must only be attempted once");
  completeLoopHealth();
  check(fixture::feeds == 1, "failed watchdog must not be reported as healthy by another feed");
}

int main(int argc, char** argv) {
  check(argc == 2, "test case required");
  const std::string name = argv[1];
  if (name == "cold-boot") coldBoot();
  else if (name == "retained-resets") retainedResets();
  else if (name == "untrusted-resets") untrustedResets();
  else if (name == "corrupt-records") corruptRecords();
  else if (name == "successful-watchdog") successfulWatchdog();
  else if (name == "configure-failure") configureFailure();
  else if (name == "subscribe-failure") subscribeFailure();
  else if (name == "feed-failure") feedFailure();
  else check(false, "unknown test case");
  std::cout << "passed " << name << '\\n';
}
`;

test("actual firmware loop health preserves reset evidence and watches only completed loops", async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "codex-loop-health-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await mkdir(path.join(temporary, "soc"));
  await Promise.all([
    ...Object.entries(headers).map(([name, content]) => writeFile(path.join(temporary, name), content)),
    writeFile(path.join(temporary, "main.cpp"), harness),
  ]);

  function compile(name, defines = []) {
    const executable = path.join(temporary, name);
    const result = spawnSync(process.env.CXX || "c++", [
      "-std=c++17", "-Wall", "-Wextra", "-Wpedantic", "-Werror",
      ...defines, "-I", temporary, "-I", firmwareSource,
      path.join(temporary, "main.cpp"), "-o", executable,
    ], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.error, undefined, `native compiler failed: ${result.error?.message}`);
    assert.equal(result.status, 0, `native compile failed:\n${result.stdout}\n${result.stderr}`);
    return executable;
  }

  function run(executable, scenario) {
    const result = spawnSync(executable, [scenario], { encoding: "utf8", timeout: 5_000 });
    assert.equal(result.error, undefined, `native test failed: ${result.error?.message}`);
    assert.equal(result.status, 0, `${scenario}:\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.stdout.trim(), `passed ${scenario}`);
  }

  const executable = compile("loop-health-default");
  for (const scenario of [
    "cold-boot", "retained-resets", "untrusted-resets", "corrupt-records",
    "successful-watchdog", "configure-failure", "subscribe-failure", "feed-failure",
  ]) {
    await t.test(scenario, () => run(executable, scenario));
  }
  await t.test("watchdog preserves an alternate SDK idle mask and panic policy", () => {
    run(compile("loop-health-alternate", ["-DTEST_ALTERNATE_SDK_CONFIG=1"]), "successful-watchdog");
  });
});
