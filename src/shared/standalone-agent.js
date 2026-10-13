const configurationFields = ["enabled", "deepseekApiKey", "speechApiKey", "model", "speechModel", "context"];

export function normalizeStandaloneAgentConfiguration(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !configurationFields.includes(key)) ||
      typeof value.enabled !== "boolean") throw new TypeError("独立助手配置格式无效");
  const result = { enabled: value.enabled };
  for (const field of ["deepseekApiKey", "speechApiKey"]) {
    const key = value[field] ?? "";
    if (typeof key !== "string" || key.length > 512 || /[^\x21-\x7e]/u.test(key)) {
      throw new TypeError("API 密钥格式无效");
    }
    result[field] = key;
  }
  if (result.enabled && !result.deepseekApiKey) throw new TypeError("请配置 DeepSeek API 密钥");
  for (const [field, fallback] of [["model", "deepseek-v4-flash"], ["speechModel", "FunAudioLLM/SenseVoiceSmall"]]) {
    const model = value[field] ?? fallback;
    if (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$/u.test(model)) {
      throw new TypeError("模型名称格式无效");
    }
    result[field] = model;
  }
  const context = value.context ?? "";
  if (typeof context !== "string" || new TextEncoder().encode(context).length > 1_200 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(context)) {
    throw new TypeError("用户上下文必须为不超过 1200 字节的文本");
  }
  result.context = context;
  return result;
}

export function validateStandaloneAgentCommand(command, value) {
  if (!["agent.configure", "agent.status", "agent.message", "agent.cancel"].includes(command)) {
    throw new TypeError("独立助手命令无效");
  }
  if (command === "agent.configure") return { configuration: normalizeStandaloneAgentConfiguration(value.configuration) };
  if (command === "agent.message") {
    if (typeof value.text !== "string" || !value.text.trim() ||
        new TextEncoder().encode(value.text).length > 2_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value.text)) {
      throw new TypeError("助手消息格式无效");
    }
    return { text: value.text.trim() };
  }
  return {};
}
