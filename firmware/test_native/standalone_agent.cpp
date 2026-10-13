#include "standalone_agent_core.hpp"
#include <cassert>
#include <iostream>

using namespace codex::firmware;

static std::string answer(const std::string& text) {
  JsonDocument response;
  response["choices"][0]["finish_reason"] = "stop";
  response["choices"][0]["message"]["content"] = text;
  return agentJson(response.as<JsonVariantConst>());
}

static std::string toolAnswer(const char* name, const char* arguments, const char* id = "call-1") {
  JsonDocument response;
  auto message = response["choices"][0]["message"].to<JsonObject>();
  message["content"] = nullptr;
  auto call = message["tool_calls"].to<JsonArray>().add<JsonObject>();
  call["type"] = "function";
  call["id"] = id;
  call["function"]["name"] = name;
  call["function"]["arguments"] = arguments;
  return agentJson(response.as<JsonVariantConst>());
}

int main() {
  const auto notCancelled = [] { return false; };
  StandaloneAgentConversation agent;
  agent.configure("test-model", "用户正在做一个桌面助手");
  int posts = 0;
  int executions = 0;
  std::string reply;
  std::string error;
  auto post = [&](const std::string& request, std::string& response, std::string&) {
    JsonDocument body;
    assert(!deserializeJson(body, request));
    assert(body["model"] == "test-model");
    assert(body["tools"].size() == 4);
    assert(body["messages"][0]["content"].as<std::string>().find("电量") != std::string::npos);
    if (++posts == 1) response = toolAnswer("set_brightness", "{\"value\":30}");
    else {
      assert(body["messages"][3]["role"] == "tool");
      assert(body["messages"][3]["tool_call_id"] == "call-1");
      assert(body["messages"][3]["content"].as<std::string>().find("30") != std::string::npos);
      response = answer("已调到百分之三十。");
    }
    return true;
  };
  const auto execute = [&](const AgentTool& tool) {
    ++executions;
    assert(tool.name == "set_brightness" && tool.value == 30);
    return std::string("{\"ok\":true,\"value\":30}");
  };
  assert(agent.run("调暗一些", "{\"电量\":90}", post, execute, notCancelled, reply, error));
  assert(executions == 1 && posts == 2 && reply == "已调到百分之三十。");

  // A later user message preserves complete tool-call groups and updates state.
  assert(agent.run("刚才调到多少", "{}", [&](const std::string& request, std::string& response, std::string&) {
    JsonDocument body;
    assert(!deserializeJson(body, request));
    assert(body["messages"].size() == 6);
    assert(body["messages"][2]["tool_calls"][0]["id"] == "call-1");
    assert(body["messages"][3]["role"] == "tool");
    response = answer("百分之三十。");
    return true;
  }, execute, notCancelled, reply, error));

  for (const auto* args : {"{\"value\":101}", "{\"value\":-1}", "{\"value\":\"30\"}",
                           "{\"value\":30,\"shell\":\"ignored\"}", "[]", "not json"}) {
    assert(!validateAgentTool({"1", "set_brightness", 0}, args));
  }
  assert(validateAgentTool({"1", "set_volume", 0}, "{\"value\":0}"));
  assert(validateAgentTool({"1", "set_volume", 0}, "{\"value\":100}"));
  assert(!validateAgentTool({"1", "shell", 0}, "{}"));
  assert(validateAgentTool({"1", "next_pet", 0}, "{\"value\":-1}"));

  agent.configure("test-model", "");
  posts = 0;
  assert(agent.run("test", "{}", [&](const std::string& request, std::string& response, std::string&) {
    if (++posts == 1) response = toolAnswer("shell", "{}");
    else {
      assert(request.find("INVALID_TOOL_ARGUMENTS") != std::string::npos);
      response = answer("不能执行这个工具。");
    }
    return true;
  }, execute, notCancelled, reply, error));
  assert(executions == 1);

  posts = 0;
  assert(!agent.run("test", "{}", [&](const std::string&, std::string& response, std::string&) {
    ++posts;
    response = toolAnswer("get_device_state", "{}", ("call-" + std::to_string(posts)).c_str());
    return true;
  }, [&](const AgentTool&) { return std::string("{}"); }, notCancelled, reply, error));
  assert(error == "TOOL_LIMIT" && posts == 5);

  bool cancelled = false;
  assert(!agent.run("test", "{}", [&](const std::string&, std::string& response, std::string&) {
    cancelled = true;
    response = toolAnswer("set_volume", "{\"value\":20}");
    return true;
  }, execute, [&] { return cancelled; }, reply, error));
  assert(error == "CANCELLED" && executions == 1);

  agent.configure("test-model", "");
  for (int turn = 0; turn < 30; ++turn) {
    assert(agent.run("hello", "{}", [](const std::string& request, std::string& response, std::string&) {
      JsonDocument body;
      assert(!deserializeJson(body, request));
      assert(body["messages"].size() <= 14);
      response = answer("你好。");
      return true;
    }, execute, notCancelled, reply, error));
  }
  assert(agentBoundedText("你好世界", 7) == "你好");
  assert(!agent.run("test", "{}", [](const std::string&, std::string& response, std::string&) {
    response = "invalid json"; return true;
  }, execute, notCancelled, reply, error));
  assert(error == "INVALID_RESPONSE");

  JsonDocument configuration;
  deserializeJson(configuration, "{\"enabled\":true,\"deepseekApiKey\":\"test-key\"}");
  assert(validStandaloneConfiguration(configuration.as<JsonObjectConst>()));
  configuration["deepseekApiKey"] = "key\r\nInjected: yes";
  assert(!validStandaloneConfiguration(configuration.as<JsonObjectConst>()));
  configuration["deepseekApiKey"] = "test";
  configuration["shell"] = "unrelated";
  assert(!validStandaloneConfiguration(configuration.as<JsonObjectConst>()));
  std::uint8_t storage[52]{};
  const std::int16_t samples[]{100, -100, 200, -200};
  AgentPcmRecording recording;
  assert(recording.begin(storage, sizeof(storage)));
  assert(recording.append(samples, 4));
  assert(!recording.append(samples, 1));
  assert(recording.finish(true) == 52);
  assert(std::memcmp(storage, "RIFF", 4) == 0);
  assert(std::memcmp(storage + 8, "WAVEfmt ", 8) == 0);
  assert(storage[24] == 0x80 && storage[25] == 0x3e);
  assert(storage[40] == 8 && storage[44] == 100 && storage[46] == 0x9c);
  assert(!recording.append(samples, 1));
  assert(recording.begin(storage, sizeof(storage)));
  assert(recording.append(samples, 4));
  assert(recording.finish(false) == 0);
  assert(!writeAgentWavHeader(storage, 3));
  assert(!writeAgentWavHeader(storage, 640'002));
  std::cout << "Standalone board agent checks passed\n";
}
