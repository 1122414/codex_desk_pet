#include "device_standalone_agent.hpp"

#include <WiFi.h>
#include <esp_crt_bundle.h>
#include <esp_http_client.h>
#include <cstring>
#include <ctime>

namespace codex::firmware {
namespace {
struct HttpResponse {
  std::string body;
  bool oversized = false;
};

esp_err_t receiveHttp(esp_http_client_event_t* event) {
  if (event->event_id != HTTP_EVENT_ON_DATA) return ESP_OK;
  auto& response = *static_cast<HttpResponse*>(event->user_data);
  if (event->data_len < 0 || response.body.size() + event->data_len > 32'768) {
    response.oversized = true;
    return ESP_FAIL;
  }
  response.body.append(static_cast<char*>(event->data), event->data_len);
  return ESP_OK;
}
}  // namespace

bool DeviceStandaloneAgent::begin(const String& configuration) {
  jobs_ = xQueueCreate(1, sizeof(Job*));
  tools_ = xQueueCreate(1, sizeof(ToolCommand));
  results_ = xQueueCreate(1, sizeof(ToolResult));
  outcomes_ = xQueueCreate(1, sizeof(StandaloneAgentOutcome*));
  if (!jobs_ || !tools_ || !results_ || !outcomes_) return false;
  if (!configure(configuration)) return false;
  return xTaskCreate(taskEntry, "board-agent", 12'288, this, 1, &task_) == pdPASS;
}

bool DeviceStandaloneAgent::configure(const String& configuration) {
  if (busy()) return false;
  JsonDocument document(&agentJsonAllocator());
  if (!configuration.isEmpty() && deserializeJson(document, configuration)) return false;
  if (!configuration.isEmpty() && !validStandaloneConfiguration(document.as<JsonObjectConst>())) return false;
  enabled_ = document["enabled"] | false;
  api_key_ = document["deepseekApiKey"] | "";
  model_ = document["model"] | "deepseek-v4-flash";
  context_ = document["context"] | "";
  configured_ = !api_key_.isEmpty();
  ++configuration_revision_;
  return true;
}

bool DeviceStandaloneAgent::submitText(const String& text, const String& context) {
  if (!task_ || !enabled_ || !configured_ || text.isEmpty() ||
      text.length() > 2'000 || context.length() > 2'048 || busy_.exchange(true)) return false;
  auto* job = new (std::nothrow) Job{generation_.load(), text, context};
  if (job && xQueueSend(jobs_, &job, 0) == pdTRUE) return true;
  delete job;
  busy_ = false;
  return false;
}

void DeviceStandaloneAgent::cancel() { ++generation_; pending_tool_serial_ = 0; }

void DeviceStandaloneAgent::poll(const ToolHandler& handler) {
  ToolCommand command;
  if (!tools_ || xQueueReceive(tools_, &command, 0) != pdTRUE) return;
  ToolResult result;
  result.serial = command.serial;
  const auto valid_serial = pending_tool_serial_.exchange(0) == command.serial;
  const auto value = valid_serial && command.generation == generation_.load()
      ? handler(AgentTool{"", command.name, command.value})
      : std::string(R"({"ok":false,"error":"CANCELLED"})");
  const auto bounded = agentBoundedText(value, sizeof(result.json) - 1);
  std::memcpy(result.json, bounded.data(), bounded.size());
  xQueueOverwrite(results_, &result);
}

bool DeviceStandaloneAgent::takeOutcome(StandaloneAgentOutcome& outcome) {
  StandaloneAgentOutcome* result = nullptr;
  if (!outcomes_ || xQueueReceive(outcomes_, &result, 0) != pdTRUE) return false;
  const auto current = result->generation == generation_.load();
  if (current) {
    outcome = *result;
    last_reply_ = result->reply;
    last_error_ = result->error;
    if (result->ok) ++completed_turns_;
  }
  delete result;
  return current;
}

void DeviceStandaloneAgent::describe(JsonObject status) const {
  status["enabled"] = enabled_;
  status["configured"] = configured_;
  status["busy"] = busy();
  status["model"] = model_;
  status["wifiConnected"] = WiFi.status() == WL_CONNECTED;
  status["lastReply"] = last_reply_;
  status["lastError"] = last_error_;
  status["completedTurns"] = completed_turns_;
}

void DeviceStandaloneAgent::taskEntry(void* context) {
  static_cast<DeviceStandaloneAgent*>(context)->run();
}

void DeviceStandaloneAgent::run() {
  std::uint32_t revision = 0;
  while (true) {
    Job* job = nullptr;
    if (xQueueReceive(jobs_, &job, portMAX_DELAY) != pdTRUE) continue;
    if (revision != configuration_revision_) {
      conversation_.configure(model_.c_str(), context_.c_str());
      revision = configuration_revision_;
    }
    std::string reply;
    std::string error;
    const auto generation = job->generation;
    const auto ok = conversation_.run(job->text.c_str(), job->context.c_str(),
        [this, generation](const std::string& body, std::string& response, std::string& failure) {
          return post(body, response, failure, generation);
        },
        [this, generation](const AgentTool& tool) { return execute(tool, generation); },
        [this, generation] { return generation != generation_.load(); }, reply, error);
    auto* outcome = new (std::nothrow) StandaloneAgentOutcome{
        generation, ok, job->text, reply.c_str(), error.c_str()};
    delete job;
    if (outcome) {
      StandaloneAgentOutcome* previous = nullptr;
      if (xQueueReceive(outcomes_, &previous, 0) == pdTRUE) delete previous;
      if (xQueueSend(outcomes_, &outcome, 0) != pdTRUE) delete outcome;
    }
    busy_ = false;
  }
}

bool DeviceStandaloneAgent::post(const std::string& body, std::string& response,
                                std::string& error, std::uint32_t generation) {
  if (generation != generation_.load()) { error = "CANCELLED"; return false; }
  if (WiFi.status() != WL_CONNECTED) { error = "WIFI_OFFLINE"; return false; }
  if (time(nullptr) < 1'700'000'000) { error = "CLOCK_NOT_READY"; return false; }
  if (body.size() > 32'768) { error = "REQUEST_LIMIT"; return false; }
  HttpResponse incoming;
  esp_http_client_config_t config{};
  config.url = "https://api.deepseek.com/chat/completions";
  config.method = HTTP_METHOD_POST;
  config.timeout_ms = 30'000;
  config.crt_bundle_attach = esp_crt_bundle_attach;
  config.disable_auto_redirect = true;
  config.event_handler = receiveHttp;
  config.user_data = &incoming;
  const auto client = esp_http_client_init(&config);
  if (!client) { error = "HTTP_INIT_FAILED"; return false; }
  const String authorization = "Bearer " + api_key_;
  esp_http_client_set_header(client, "Authorization", authorization.c_str());
  esp_http_client_set_header(client, "Content-Type", "application/json");
  esp_http_client_set_post_field(client, body.data(), body.size());
  const auto result = esp_http_client_perform(client);
  const auto status = esp_http_client_get_status_code(client);
  esp_http_client_cleanup(client);
  if (generation != generation_.load()) { error = "CANCELLED"; return false; }
  if (incoming.oversized) { error = "RESPONSE_LIMIT"; return false; }
  if (result != ESP_OK) { error = "HTTPS_FAILED"; return false; }
  if (status != 200) { error = "DEEPSEEK_HTTP_" + std::to_string(status); return false; }
  response = std::move(incoming.body);
  return true;
}

std::string DeviceStandaloneAgent::execute(const AgentTool& tool, std::uint32_t generation) {
  ToolCommand command;
  command.generation = generation;
  command.serial = ++tool_serial_;
  command.value = tool.value;
  std::strncpy(command.name, tool.name.c_str(), sizeof(command.name) - 1);
  xQueueReset(results_);
  pending_tool_serial_ = command.serial;
  if (generation != generation_.load() || xQueueSend(tools_, &command, 0) != pdTRUE)
    return R"({"ok":false,"error":"CANCELLED"})";
  const auto started = millis();
  ToolResult result;
  while (millis() - started < 5'000U && generation == generation_.load()) {
    if (xQueueReceive(results_, &result, pdMS_TO_TICKS(50)) == pdTRUE && result.serial == command.serial)
      return result.json;
  }
  auto expected = command.serial;
  pending_tool_serial_.compare_exchange_strong(expected, 0);
  return R"({"ok":false,"error":"TOOL_TIMEOUT"})";
}

}  // namespace codex::firmware
