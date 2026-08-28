import { randomUUID } from "node:crypto";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-v4-flash";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_HISTORY_MESSAGES = 40;
const MAX_HISTORY_BYTES = 64 * 1024;
const MAX_INPUT_BYTES = 16 * 1024;

function boundedText(value, maximumBytes, label) {
  if (typeof value !== "string") throw new TypeError(`${label}必须是文本`);
  const text = value.trim();
  if (!text) throw new RangeError(`${label}不能为空`);
  if (Buffer.byteLength(text) > maximumBytes) {
    throw new RangeError(`${label}超过大小限制`);
  }
  return text;
}

function normalizeBaseUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new TypeError("DeepSeek Base URL 必须是无凭据的 HTTPS 地址");
  }
  return url.toString().replace(/\/$/u, "");
}

function normalizeInput(input) {
  if (typeof input === "string") return boundedText(input, MAX_INPUT_BYTES, "DeepSeek 输入");
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError("DeepSeek 输入不能为空");
  }
  const parts = input.map((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) {
      throw new TypeError("DeepSeek 输入格式无效");
    }
    if (part.type === "localImage") {
      const error = new Error("DeepSeek 当前公开 API 不支持图片输入");
      error.code = "AI_VISION_UNSUPPORTED";
      throw error;
    }
    if (part.type !== "text") throw new TypeError(`DeepSeek 不支持输入类型：${part.type ?? "unknown"}`);
    return boundedText(part.text, MAX_INPUT_BYTES, "DeepSeek 文本输入");
  });
  return boundedText(parts.join("\n"), MAX_INPUT_BYTES, "DeepSeek 输入");
}

function trimHistory(messages) {
  const history = messages.slice(-MAX_HISTORY_MESSAGES);
  while (
    history.length > 1 &&
    Buffer.byteLength(JSON.stringify(history)) > MAX_HISTORY_BYTES
  ) {
    history.shift();
  }
  return history;
}

function responseErrorMessage(body) {
  try {
    const value = JSON.parse(body);
    const message = value?.error?.message;
    if (typeof message === "string" && message.trim()) return message.trim().slice(0, 300);
  } catch {
    // The HTTP status remains sufficient when the upstream body is not JSON.
  }
  return null;
}

export class DeepSeekConversation {
  #threads = new Map();
  #closed = false;

  constructor({
    apiKey = process.env.DEEPSEEK_API_KEY ?? "",
    baseUrl = process.env.DEEPSEEK_BASE_URL ?? DEFAULT_BASE_URL,
    model = process.env.DEEPSEEK_MODEL ?? DEFAULT_MODEL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    if (typeof fetchImpl !== "function") throw new TypeError("DeepSeekConversation requires fetch");
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000) {
      throw new RangeError("DeepSeek conversation timeout must be at least one second");
    }
    this.apiKey = typeof apiKey === "string" ? apiKey.trim() : "";
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.model = boundedText(model, 128, "DeepSeek 模型名");
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.supportsVision = false;
    this.provider = "deepseek";
  }

  requireConnected() {
    if (this.#closed) throw new Error("DeepSeek 对话服务已关闭");
    if (!this.apiKey) throw new Error("尚未配置 DEEPSEEK_API_KEY");
  }

  async startThread({
    ephemeral = true,
    approvalPolicy = "never",
    sandbox = "read-only",
    developerInstructions,
    serviceName,
    responseFormat = "text",
  } = {}) {
    this.requireConnected();
    if (!ephemeral || approvalPolicy !== "never" || sandbox !== "read-only") {
      throw new Error("DeepSeek 对话层只允许临时、只读、无工具的会话");
    }
    const instructions = boundedText(
      developerInstructions,
      MAX_INPUT_BYTES,
      "DeepSeek 会话指令",
    );
    const normalizedServiceName = boundedText(serviceName, 128, "DeepSeek 服务名");
    if (!new Set(["text", "json"]).has(responseFormat)) {
      throw new RangeError("DeepSeek 回复格式只能是 text 或 json");
    }
    const threadId = randomUUID();
    this.#threads.set(threadId, {
      active: null,
      instructions,
      messages: [],
      responseFormat,
      serviceName: normalizedServiceName,
    });
    return threadId;
  }

  async runTurn(threadId, input) {
    this.requireConnected();
    const thread = this.#threads.get(threadId);
    if (!thread) throw new Error("DeepSeek 会话不存在或已经结束");
    if (thread.active) throw new Error("同一 DeepSeek 会话不能同时运行两个回合");
    const userText = normalizeInput(input);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("等待 DeepSeek 回复超时")), this.timeoutMs);
    timeout.unref?.();
    thread.active = controller;
    try {
      const requestMessages = [
        { role: "system", content: thread.instructions },
        ...thread.messages,
        { role: "user", content: userText },
      ];
      const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          messages: requestMessages,
          stream: false,
          thinking: { type: "disabled" },
          max_tokens: 1_024,
          ...(thread.responseFormat === "json"
            ? { response_format: { type: "json_object" } }
            : {}),
        }),
        signal: controller.signal,
      });
      const body = await response.text();
      if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) {
        throw new Error("DeepSeek API 响应超过大小限制");
      }
      if (!response.ok) {
        const detail = responseErrorMessage(body);
        throw new Error(`DeepSeek API 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`);
      }
      let value;
      try {
        value = JSON.parse(body);
      } catch {
        throw new Error("DeepSeek API 返回了无效 JSON");
      }
      const choice = value?.choices?.[0];
      if (choice?.finish_reason && choice.finish_reason !== "stop") {
        throw new Error(`DeepSeek 回复未正常完成：${choice.finish_reason}`);
      }
      const reply = typeof choice?.message?.content === "string"
        ? choice.message.content.trim()
        : "";
      if (!reply) throw new Error("DeepSeek 没有返回可显示的回复");
      thread.messages = trimHistory([
        ...thread.messages,
        { role: "user", content: userText },
        { role: "assistant", content: reply },
      ]);
      return {
        threadId,
        turnId: typeof value.id === "string" && value.id ? value.id : randomUUID(),
        reply,
      };
    } catch (error) {
      if (error?.name === "AbortError" || controller.signal.aborted) {
        throw new Error(controller.signal.reason?.message ?? "等待 DeepSeek 回复超时");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      if (thread.active === controller) thread.active = null;
    }
  }

  close(reason = "DeepSeek 对话服务已关闭") {
    if (this.#closed) return;
    this.#closed = true;
    for (const thread of this.#threads.values()) {
      thread.active?.abort(new Error(reason));
    }
    this.#threads.clear();
  }
}
