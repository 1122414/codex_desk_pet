#include "firmware_app.hpp"
#include "loop_health.hpp"

SET_LOOP_TASK_STACK_SIZE(32 * 1024);

codex::firmware::FirmwareApp app;

void setup() {
  codex::firmware::beginLoopHealth();
  app.setup();
  codex::firmware::startLoopWatchdog();
}

void loop() {
  app.loop();
  codex::firmware::completeLoopHealth();
}
