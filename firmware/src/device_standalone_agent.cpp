#include "device_standalone_agent.hpp"

#include <WiFi.h>
#include <esp_crt_bundle.h>
#include <esp_http_client.h>
#include <cstring>
#include <ctime>
#include <algorithm>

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
  speech_api_key_ = document["speechApiKey"] | "";
  speech_model_ = document["speechModel"] | "FunAudioLLM/SenseVoiceSmall";
  configured_ = !api_key_.isEmpty();
  ++configuration_revision_;
  return true;
}

bool DeviceStandaloneAgent::submitText(const String& text, const String& context) {
  if (!task_ || !enabled_ || !configured_ || text.isEmpty() ||
      text.length() > 2'000 || context.length() > 2'048 || busy_.exchange(true)) return false;
  last_error_ = "";
  auto* job = new (std::nothrow) Job{generation_.next(), text, context};
  if (job && xQueueSend(jobs_, &job, 0) == pdTRUE) return true;
  delete job;
  busy_ = false;
  return false;
}

bool DeviceStandaloneAgent::beginRecording(const String& context) {
  if (!task_ || !enabled_ || !configured_ || speech_api_key_.isEmpty() ||
      context.length() > 2'048 || busy_.exchange(true)) return false;
  last_error_ = "";
  recording_job_ = new (std::nothrow) Job{generation_.next(), "", context};
  if (recording_job_) recording_job_->wave = static_cast<std::uint8_t*>(
      heap_caps_malloc(640'044, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (recording_job_ && recording_.begin(recording_job_->wave, 640'044)) return true;
  delete recording_job_;
  recording_job_ = nullptr;
  busy_ = false;
  return false;
}

bool DeviceStandaloneAgent::appendRecording(const std::int16_t* samples, std::size_t count) {
  return recording_job_ && recording_job_->generation == generation_.current() && recording_.append(samples, count);
}

bool DeviceStandaloneAgent::finishRecording(bool heard_speech) {
  if (!recording_job_) return false;
  auto* job = recording_job_;
  recording_job_ = nullptr;
  job->wave_bytes = recording_.finish(heard_speech);
  if (job->wave_bytes > 44) {
    if (xQueueSend(jobs_, &job, 0) == pdTRUE) return true;
  }
  delete job;
  busy_ = false;
  return false;
}

void DeviceStandaloneAgent::cancel() {
  generation_.next();
  tool_lease_.clear();
  if (recording_job_) {
    recording_.reset();
    delete recording_job_;
    recording_job_ = nullptr;
    busy_ = false;
  }
}

void DeviceStandaloneAgent::poll(const ToolHandler& handler) {
  ToolCommand command;
  if (!tools_ || xQueueReceive(tools_, &command, 0) != pdTRUE) return;
  ToolResult result;
  result.serial = command.serial;
  const auto valid_serial = tool_lease_.claim(command.serial);
  const auto value = valid_serial && command.generation == generation_.current()
      ? handler(AgentTool{"", command.name, command.value})
      : std::string(R"({"ok":false,"error":"CANCELLED"})");
  const auto bounded = agentBoundedText(value, sizeof(result.json) - 1);
  std::memcpy(result.json, bounded.data(), bounded.size());
  xQueueOverwrite(results_, &result);
}

bool DeviceStandaloneAgent::takeOutcome(StandaloneAgentOutcome& outcome) {
  StandaloneAgentOutcome* result = nullptr;
  if (!outcomes_ || xQueueReceive(outcomes_, &result, 0) != pdTRUE) return false;
  const auto current = result->generation == generation_.current();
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
  status["speechConfigured"] = !speech_api_key_.isEmpty();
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
    const auto transcribed = !job->wave || transcribe(*job, job->text, error);
    std::free(job->wave);
    job->wave = nullptr;
    job->wave_bytes = 0;
    const auto ok = transcribed && conversation_.run(job->text.c_str(), job->context.c_str(),
        [this, generation](const std::string& body, std::string& response, std::string& failure) {
          return post(body, response, failure, generation);
        },
        [this, generation](const AgentTool& tool) { return execute(tool, generation); },
        [this, generation] { return generation != generation_.current(); }, reply, error);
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

bool DeviceStandaloneAgent::transcribe(const Job& job, String& text, std::string& error) {
  if (job.generation != generation_.current()) { error = "CANCELLED"; return false; }
  if (WiFi.status() != WL_CONNECTED) { error = "WIFI_OFFLINE"; return false; }
  if (time(nullptr) < 1'700'000'000) { error = "CLOCK_NOT_READY"; return false; }
  const String boundary = "CodexTab5Audio";
  const String prefix = "--" + boundary + "\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n" +
      speech_model_ + "\r\n--" + boundary +
      "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n";
  const String suffix = "\r\n--" + boundary + "--\r\n";
  HttpResponse incoming;
  esp_http_client_config_t config{};
  config.url = "https://api.siliconflow.cn/v1/audio/transcriptions";
  config.method = HTTP_METHOD_POST;
  config.timeout_ms = 30'000;
  config.crt_bundle_attach = esp_crt_bundle_attach;
  config.disable_auto_redirect = true;
  const auto client = esp_http_client_init(&config);
  if (!client) { error = "HTTP_INIT_FAILED"; return false; }
  const String authorization = "Bearer " + speech_api_key_;
  const String content_type = "multipart/form-data; boundary=" + boundary;
  esp_http_client_set_header(client, "Authorization", authorization.c_str());
  esp_http_client_set_header(client, "Content-Type", content_type.c_str());
  const auto total = prefix.length() + job.wave_bytes + suffix.length();
  bool ok = esp_http_client_open(client, total) == ESP_OK;
  const auto write = [this, client, &job](const char* data, std::size_t bytes) {
    std::size_t offset = 0;
    const auto start = millis();
    while (offset < bytes && job.generation == generation_.current() && millis() - start < 30'000U) {
      const auto chunk = std::min<std::size_t>(bytes - offset, 4'096);
      const auto written = esp_http_client_write(client, data + offset, chunk);
      if (written <= 0) return false;
      offset += written;
    }
    return offset == bytes;
  };
  if (ok) ok = write(prefix.c_str(), prefix.length()) &&
      write(reinterpret_cast<const char*>(job.wave), job.wave_bytes) && write(suffix.c_str(), suffix.length());
  if (ok) {
    esp_http_client_fetch_headers(client);
    if (esp_http_client_get_status_code(client) != 200) {
      error = "SPEECH_HTTP_" + std::to_string(esp_http_client_get_status_code(client));
      ok = false;
    }
  }
  if (ok) {
    char buffer[1'024];
    const auto started = millis();
    while (job.generation == generation_.current() && millis() - started < 30'000U) {
      const auto count = esp_http_client_read(client, buffer, sizeof(buffer));
      if (count < 0) { ok = false; break; }
      if (count == 0) { ok = esp_http_client_is_complete_data_received(client); break; }
      if (incoming.body.size() + count > 8'192) { error = "SPEECH_RESPONSE_LIMIT"; ok = false; break; }
      incoming.body.append(buffer, count);
    }
    ok = ok && esp_http_client_is_complete_data_received(client);
  }
  esp_http_client_close(client);
  esp_http_client_cleanup(client);
  if (job.generation != generation_.current()) { error = "CANCELLED"; return false; }
  if (!ok) { if (error.empty()) error = "SPEECH_HTTPS_FAILED"; return false; }
  JsonDocument transcript(&agentJsonAllocator());
  if (deserializeJson(transcript, incoming.body) || !transcript["text"].is<const char*>()) {
    error = "INVALID_TRANSCRIPT"; return false;
  }
  text = transcript["text"].as<const char*>();
  text.trim();
  if (text.isEmpty() || text.length() > 2'000) { error = "EMPTY_OR_LONG_TRANSCRIPT"; return false; }
  return true;
}

bool DeviceStandaloneAgent::post(const std::string& body, std::string& response,
                                std::string& error, std::uint32_t generation) {
  if (generation != generation_.current()) { error = "CANCELLED"; return false; }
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
  if (generation != generation_.current()) { error = "CANCELLED"; return false; }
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
  if (command.serial == 0) command.serial = ++tool_serial_;
  command.value = tool.value;
  std::strncpy(command.name, tool.name.c_str(), sizeof(command.name) - 1);
  xQueueReset(results_);
  tool_lease_.publish(command.serial);
  if (generation != generation_.current() || xQueueSend(tools_, &command, 0) != pdTRUE) {
    tool_lease_.retire(command.serial);
    return R"({"ok":false,"error":"CANCELLED"})";
  }
  const auto started = millis();
  ToolResult result;
  while (millis() - started < 5'000U && generation == generation_.current()) {
    if (xQueueReceive(results_, &result, pdMS_TO_TICKS(50)) == pdTRUE && result.serial == command.serial)
      return result.json;
  }
  tool_lease_.retire(command.serial);
  return R"({"ok":false,"error":"TOOL_TIMEOUT"})";
}

}  // namespace codex::firmware
