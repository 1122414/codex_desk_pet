const elements = Object.fromEntries([
  "bridge-status", "pet-name", "pet-state", "pet-select", "next-title", "next-detail",
  "summary-title", "summary-detail", "focus-status", "focus-countdown", "focus-presets",
  "focus-pause", "focus-resume", "focus-skip", "focus-stop", "focus-stats",
  "reminder-form", "reminder-text", "reminder-due", "reminder-count", "reminder-list",
  "scene-status", "scene-list", "scene-result", "calendar-status", "calendar-toggle",
  "event-speech-toggle", "voice-reminder-toggle", "care-toggle", "calendar-detail",
  "companion-reply", "companion-form", "companion-input", "codex-connection",
  "quota-remaining", "today-tokens", "start-pairing", "pairing-code", "device-list",
  "wifi-device-id", "wifi-ssid", "wifi-password", "bridge-host", "bridge-port",
  "provision-wifi", "care-save", "care-minimum-minutes", "care-maximum-minutes",
  "display-status", "display-device-id", "display-mac-id", "display-fps",
  "display-refresh", "display-start", "display-stop",
  "care-auto-listen-seconds", "care-persona", "care-action-list", "care-app-presets",
  "care-media-presets", "care-observe-now", "care-stop", "toast", "home-info-save",
  "weather-enabled", "weather-auto-location", "weather-location", "weather-latitude", "weather-longitude",
  "weather-settings-status", "quote-enabled", "quote-settings-status",
].map((id) => [id, document.getElementById(id)]));

const FOCUS_LABELS = {
  idle: "待命",
  focusing: "专注中",
  resting: "休息中",
  paused: "已暂停",
};

const CALENDAR_LABELS = {
  disabled: "未启用",
  unavailable: "不可用",
  denied: "权限未授权",
  ready: "只读已连接",
  failed: "读取失败",
};

const CARE_ACTION_LABELS = {
  capture_now: "立即再观察",
  set_tab5_brightness: "调整 Tab5 亮度",
  set_tab5_volume: "调整 Tab5 音量",
  open_app: "打开应用预设",
  open_media_preset: "打开媒体预设",
  set_macos_volume: "调整 Mac 音量",
  schedule_follow_up: "安排后续观察",
};

let csrfToken = "";
let snapshot = null;
let pets = [];
let reminders = [];
let scenes = [];
let devices = [];
let macDisplays = [];
let displayStatus = { available: false, mode: "pointer", state: "idle", eventsSent: 0, eventsDropped: 0, error: null };
let assistantSettings = null;
let careSettings = null;
let toastTimer = null;

function commandId() {
  return crypto.randomUUID();
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
  return body;
}

function mutate(url, body = {}) {
  return fetchJson(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Codex-Desk-CSRF": csrfToken,
    },
    body: JSON.stringify({ ...body, commandId: commandId() }),
  });
}

function showToast(message) {
  elements.toast.textContent = String(message);
  elements.toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elements.toast.classList.remove("visible"), 2_800);
}

function setToggle(button, enabled, label) {
  button.setAttribute("aria-pressed", String(enabled));
  button.textContent = `${label} ${enabled ? "开" : "关"}`;
}

function formatDateTime(value) {
  if (!Number.isFinite(value)) return "时间未知";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function formatNumber(value) {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(Number(value) || 0);
}

function formatRemaining(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1_000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function currentPet() {
  return pets.find((pet) => pet.id === snapshot?.pet?.selectedId) ?? pets[0] ?? null;
}

function renderSnapshot(nextSnapshot) {
  snapshot = nextSnapshot;
  const bridgeHost = snapshot.assistant?.macStatus?.ipAddress;
  if (
    !elements["bridge-host"].value &&
    typeof bridgeHost === "string" &&
    /^(?!127\.)(?:\d{1,3}\.){3}\d{1,3}$/.test(bridgeHost)
  ) {
    elements["bridge-host"].value = bridgeHost;
  }
  const connected = snapshot.connection.status === "connected";
  const aiReady = snapshot.capabilities?.companionChat === true;
  elements["bridge-status"].classList.toggle("connected", connected || aiReady);
  elements["bridge-status"].querySelector("span").textContent = connected
    ? `${String(snapshot.connection.mode || "direct").toUpperCase()} · 已连接`
    : aiReady ? "DEEPSEEK · 已配置"
    : snapshot.connection.status === "reconnecting" ? "正在重连" : "未连接";
  elements["codex-connection"].textContent = connected
    ? "已连接"
    : snapshot.connection.mode === "disabled" ? "已停用" : "未连接";

  const pet = currentPet();
  elements["pet-name"].textContent = pet?.displayName || "桌面伙伴";
  elements["pet-state"].textContent = {
    ready: "在桌面陪你",
    running: "正在陪你工作",
    "needs-input": "有一件事需要处理",
    reviewing: "正在检查",
    completed: "刚刚完成一件事",
    blocked: "遇到问题，请回 Mac 查看",
  }[snapshot.presentation?.state] || "在桌面陪你";
  if (pet) elements["pet-select"].value = pet.id;

  renderFocus(snapshot.assistant?.focus);
  renderNext(snapshot.assistant);
  renderPrivacy(snapshot.assistant, snapshot.care);
  renderHomeInformationStatus(snapshot.assistant);

  const quota = snapshot.quota;
  elements["quota-remaining"].textContent = quota?.available
    ? `${Math.max(0, 100 - quota.usedPercent)}%`
    : "--";
  elements["today-tokens"].textContent = snapshot.accountTokens?.todayAvailable
    ? formatNumber(snapshot.accountTokens.today)
    : "--";
}

function renderFocus(focus) {
  if (!focus) return;
  elements["focus-status"].textContent = FOCUS_LABELS[focus.status] || focus.status;
  const remaining = focus.status === "paused"
    ? focus.remainingMs
    : Number.isFinite(focus.endsAt) ? focus.endsAt - Date.now() : null;
  elements["focus-countdown"].textContent = Number.isFinite(remaining)
    ? `${focus.status === "resting" ? "休息" : focus.status === "paused" ? "暂停" : "本轮"} ${formatRemaining(remaining)}`
    : "选择一个预设开始";
  elements["focus-pause"].disabled = !["focusing", "resting"].includes(focus.status);
  elements["focus-resume"].disabled = focus.status !== "paused";
  elements["focus-skip"].disabled = focus.status !== "resting" && focus.pausedPhase !== "resting";
  elements["focus-stop"].disabled = focus.status === "idle";
  for (const button of elements["focus-presets"].querySelectorAll("button")) {
    button.disabled = focus.status !== "idle";
  }
  elements["focus-stats"].textContent = `今日 ${focus.statistics?.minutesToday || 0} 分钟 · ${focus.statistics?.roundsToday || 0} 轮`;
}

function renderNext(assistant) {
  const calendar = assistant?.calendar?.nextEvent;
  const reminder = assistant?.reminders?.next;
  const candidates = [
    calendar ? { title: calendar.title, time: calendar.startsAt, detail: "下一项日程" } : null,
    reminder ? { title: reminder.text, time: reminder.dueAt, detail: "下一条提醒" } : null,
  ].filter(Boolean).sort((left, right) => left.time - right.time);
  const next = candidates[0];
  elements["next-title"].textContent = next?.title || "今天没有待处理事项";
  elements["next-detail"].textContent = next
    ? `${next.detail} · ${formatDateTime(next.time)}`
    : "可以从一轮专注开始";
}

function renderPrivacy(assistant, care) {
  const calendar = assistant?.calendar || {};
  setToggle(elements["calendar-toggle"], Boolean(calendar.enabled), "日历");
  setToggle(elements["event-speech-toggle"], assistant?.eventSpeechEnabled !== false, "播报");
  setToggle(elements["voice-reminder-toggle"], assistant?.voiceReminderEnabled !== false, "语音");
  setToggle(elements["care-toggle"], Boolean(care?.enabled), "关怀");
  elements["calendar-status"].textContent = CALENDAR_LABELS[calendar.status] || "不可用";
  if (calendar.status === "ready") {
    elements["calendar-detail"].textContent = calendar.nextEvent
      ? `下一项：${calendar.nextEvent.title} · ${formatDateTime(calendar.nextEvent.startsAt)}；今日全天 ${calendar.allDayCount || 0} 项。`
      : `未来 24 小时无非全天日程；今日全天 ${calendar.allDayCount || 0} 项。`;
  } else if (calendar.error) {
    elements["calendar-detail"].textContent = calendar.error;
  } else {
    elements["calendar-detail"].textContent = "不会读取备注、参与人、位置或会议链接。";
  }
}

function renderFocusPresets() {
  const presets = assistantSettings?.focusPresets || snapshot?.assistant?.focusPresets || [];
  elements["focus-presets"].replaceChildren(...presets.map((preset) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "preset-button";
    button.textContent = `${preset.label} · 休息 ${preset.restMinutes} 分钟`;
    button.addEventListener("click", () => focusAction("start", { presetId: preset.id }));
    return button;
  }));
  renderFocus(snapshot?.assistant?.focus);
}

function formatPresetLines(presets, valueKey) {
  return presets.map((preset) => `${preset.id} | ${preset.label} | ${preset[valueKey]}`).join("\n");
}

function parsePresetLines(text, valueKey, label) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 20) throw new Error(`${label}最多允许 20 项`);
  return lines.map((line, index) => {
    const parts = line.split("|").map((part) => part.trim());
    if (parts.length !== 3 || parts.some((part) => !part)) {
      throw new Error(`${label}第 ${index + 1} 行必须使用“ID | 名称 | 值”格式`);
    }
    return { id: parts[0], label: parts[1], [valueKey]: parts[2] };
  });
}

function renderCareSettings() {
  if (!careSettings) return;
  elements["care-minimum-minutes"].value = careSettings.observationMinimumMinutes;
  elements["care-maximum-minutes"].value = careSettings.observationMaximumMinutes;
  elements["care-auto-listen-seconds"].value = careSettings.autoListenSeconds;
  elements["care-persona"].value = careSettings.persona;
  elements["care-app-presets"].value = formatPresetLines(careSettings.appPresets, "bundleId");
  elements["care-media-presets"].value = formatPresetLines(careSettings.mediaPresets, "url");
  for (const checkbox of elements["care-action-list"].querySelectorAll("input")) {
    checkbox.checked = careSettings.allowedActions.includes(checkbox.value);
  }
}

function renderHomeInformationSettings() {
  if (!assistantSettings) return;
  const weather = assistantSettings.weather || {};
  const quote = assistantSettings.quote || {};
  elements["weather-enabled"].checked = Boolean(weather.enabled);
  elements["weather-auto-location"].checked = Boolean(weather.automaticLocation);
  elements["weather-location"].value = weather.locationLabel || "";
  elements["weather-latitude"].value = weather.latitude ?? "";
  elements["weather-longitude"].value = weather.longitude ?? "";
  elements["quote-enabled"].checked = Boolean(quote.enabled);
  syncWeatherLocationInputs();
  renderHomeInformationStatus(snapshot?.assistant);
}

function syncWeatherLocationInputs() {
  const automatic = elements["weather-auto-location"].checked;
  for (const id of ["weather-location", "weather-latitude", "weather-longitude"]) {
    elements[id].disabled = automatic;
  }
}

function renderHomeInformationStatus(assistant) {
  const weather = assistant?.weather;
  const quote = assistant?.quote;
  elements["weather-settings-status"].textContent = {
    disabled: "未启用",
    loading: "正在同步天气…",
    ready: `${weather?.locationLabel || "已配置"} · ${weather?.condition || "已同步"} ${weather?.temperatureC ?? "--"}°`,
    stale: `暂时使用缓存 · ${weather?.error || "同步失败"}`,
    failed: weather?.error || "天气同步失败",
  }[weather?.status] || "尚未配置";
  elements["quote-settings-status"].textContent = {
    disabled: "未启用",
    loading: "正在准备今日句笺…",
    ready: `${quote?.tone || "今日"} · ${quote?.attribution || "本地句库"}`,
    stale: "暂时使用上一条句子",
    failed: quote?.error || "今日句笺暂不可用",
  }[quote?.status] || "尚未配置";
}

async function focusAction(action, body = {}) {
  try {
    const result = await mutate(`/api/focus/${action}`, body);
    if (snapshot) renderFocus(result.focus);
    await loadSummary();
    showToast({ start: "专注已开始", pause: "专注已暂停", resume: "继续专注", skip: "已跳过休息", stop: "本轮已结束" }[action]);
  } catch (error) {
    showToast(error.message);
  }
}

function reminderButton(label, className, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", handler);
  return button;
}

function renderReminders() {
  elements["reminder-count"].textContent = `${reminders.length} 条`;
  if (!reminders.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "暂无未完成提醒";
    elements["reminder-list"].replaceChildren(empty);
    return;
  }
  elements["reminder-list"].replaceChildren(...reminders.map((reminder) => {
    const row = document.createElement("div");
    row.className = "reminder-row";
    const content = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = reminder.text;
    const detail = document.createElement("small");
    detail.textContent = `${formatDateTime(reminder.dueAt)}${reminder.status === "fired" ? " · 已到期" : ""}`;
    content.append(title, detail);
    const actions = document.createElement("div");
    actions.className = "row-actions";
    actions.append(
      reminderButton("完成", "mini-button", () => reminderAction(reminder.id, "complete")),
      reminderButton("10 分钟", "mini-button", () => reminderAction(reminder.id, "snooze", "10m")),
      reminderButton("1 小时", "mini-button", () => reminderAction(reminder.id, "snooze", "1h")),
      reminderButton("明天", "mini-button", () => reminderAction(reminder.id, "snooze", "tomorrow")),
      reminderButton("关闭", "mini-button danger", () => reminderAction(reminder.id, "dismiss")),
    );
    row.append(content, actions);
    return row;
  }));
}

async function loadReminders() {
  const result = await fetchJson("/api/reminders");
  reminders = result.reminders;
  renderReminders();
}

async function createReminder(event) {
  event.preventDefault();
  const text = elements["reminder-text"].value.trim();
  const dueAt = new Date(elements["reminder-due"].value).getTime();
  if (!text || !Number.isFinite(dueAt)) {
    showToast("请填写提醒内容和时间");
    return;
  }
  try {
    await mutate("/api/reminders", { text, dueAt });
    elements["reminder-text"].value = "";
    await Promise.all([loadReminders(), loadSummary()]);
    showToast("提醒已创建");
  } catch (error) {
    showToast(error.message);
  }
}

async function reminderAction(id, action, option = null) {
  try {
    await mutate(`/api/reminders/${encodeURIComponent(id)}/${action}`, option ? { option } : {});
    await Promise.all([loadReminders(), loadSummary()]);
    showToast(action === "complete" ? "提醒已完成" : action === "dismiss" ? "提醒已关闭" : "提醒已推迟");
  } catch (error) {
    showToast(error.message);
  }
}

function renderScenes() {
  elements["scene-status"].textContent = scenes.length ? `${scenes.length} 个` : "未配置";
  if (!scenes.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "尚未配置场景；可在本机设置文件中添加最多 8 个白名单场景。";
    elements["scene-list"].replaceChildren(empty);
    return;
  }
  elements["scene-list"].replaceChildren(...scenes.map((scene) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "scene-button";
    button.disabled = !scene.ready;
    const title = document.createElement("strong");
    title.textContent = scene.label;
    const detail = document.createElement("span");
    detail.textContent = scene.ready ? `${scene.actions.length} 个白名单动作` : "配置尚未就绪";
    button.append(title, detail);
    button.addEventListener("click", () => runScene(scene));
    return button;
  }));
}

async function loadScenes() {
  const result = await fetchJson("/api/scenes");
  scenes = result.scenes;
  renderScenes();
}

async function runScene(scene) {
  elements["scene-result"].textContent = `${scene.label}正在执行…`;
  const deviceId = devices.find((device) => device.connected)?.deviceId ?? null;
  try {
    const result = await mutate(`/api/scenes/${encodeURIComponent(scene.id)}/run`, deviceId ? { deviceId } : {});
    const execution = result.execution;
    elements["scene-result"].textContent = execution.status === "succeeded"
      ? `${scene.label}已完成，共 ${execution.steps.length} 步。`
      : `${scene.label}未完成：${execution.error || "未知错误"}`;
  } catch (error) {
    elements["scene-result"].textContent = `${scene.label}未完成：${error.message}`;
  }
}

async function loadSettings() {
  const [assistantResult, careResult] = await Promise.all([
    fetchJson("/api/assistant/settings"),
    fetchJson("/api/care/settings"),
  ]);
  assistantSettings = assistantResult.assistant;
  careSettings = careResult.care;
  renderFocusPresets();
  renderCareSettings();
  renderHomeInformationSettings();
}

async function updateAssistantSetting(key, value) {
  try {
    const result = await mutate("/api/assistant/settings", { assistant: { [key]: value } });
    assistantSettings = result.assistant;
    await loadSummary();
    showToast("设置已保存");
  } catch (error) {
    showToast(error.message);
  }
}

async function toggleCare() {
  try {
    const enabled = !Boolean(snapshot?.care?.enabled ?? careSettings?.enabled);
    const result = await mutate("/api/care/settings", { care: { enabled } });
    careSettings = result.care;
    renderCareSettings();
    setToggle(elements["care-toggle"], enabled, "关怀");
    showToast(enabled ? "主动摄像头关怀已开启" : "主动摄像头关怀已关闭");
  } catch (error) {
    showToast(error.message);
  }
}

async function saveCareSettings() {
  const minimum = Number(elements["care-minimum-minutes"].value);
  const maximum = Number(elements["care-maximum-minutes"].value);
  if (!Number.isInteger(minimum) || !Number.isInteger(maximum) || minimum > maximum) {
    showToast("最短观察时间不能晚于最长观察时间");
    return;
  }
  try {
    const care = {
      observationMinimumMinutes: minimum,
      observationMaximumMinutes: maximum,
      autoListenSeconds: Number(elements["care-auto-listen-seconds"].value),
      persona: elements["care-persona"].value,
      allowedActions: [...elements["care-action-list"].querySelectorAll("input:checked")]
        .map((checkbox) => checkbox.value),
      appPresets: parsePresetLines(elements["care-app-presets"].value, "bundleId", "应用预设"),
      mediaPresets: parsePresetLines(elements["care-media-presets"].value, "url", "媒体预设"),
    };
    const result = await mutate("/api/care/settings", { care });
    careSettings = result.care;
    renderCareSettings();
    showToast("陪伴与白名单预设已保存");
  } catch (error) {
    showToast(error.message);
  }
}

async function saveHomeInformationSettings() {
  const latitudeText = elements["weather-latitude"].value.trim();
  const longitudeText = elements["weather-longitude"].value.trim();
  const weather = {
    enabled: elements["weather-enabled"].checked,
    automaticLocation: elements["weather-auto-location"].checked,
    locationLabel: elements["weather-location"].value.trim(),
    latitude: latitudeText ? Number(latitudeText) : null,
    longitude: longitudeText ? Number(longitudeText) : null,
  };
  try {
    const quote = { enabled: elements["quote-enabled"].checked };
    elements["home-info-save"].disabled = true;
    elements["home-info-save"].textContent = "正在刷新…";
    const result = await mutate("/api/assistant/settings", { assistant: { weather, quote } });
    assistantSettings = result.assistant;
    renderHomeInformationSettings();
    showToast("主页天气与今日一句已保存");
  } catch (error) {
    showToast(error.message);
  } finally {
    elements["home-info-save"].disabled = false;
    elements["home-info-save"].textContent = "保存并刷新";
  }
}

async function observeNow() {
  try {
    await mutate("/api/care/observe");
    showToast("已请求 Tab5 手动观察一次");
  } catch (error) {
    showToast(error.message);
  }
}

async function stopCareConversation() {
  try {
    await mutate("/api/care/stop");
    showToast("本轮陪伴对话已停止");
  } catch (error) {
    showToast(error.message);
  }
}

async function loadSummary() {
  try {
    const { summary } = await fetchJson("/api/assistant/summary?period=auto");
    elements["summary-title"].textContent = summary.period === "morning" ? "早间概览" : "晚间回顾";
    elements["summary-detail"].textContent = summary.period === "morning"
      ? `${summary.reminders.pendingCount} 条待办提醒 · 建议从 ${summary.suggestedFocusPreset?.label || "一轮专注"}开始`
      : `今日 ${summary.focus.roundsToday} 轮专注 · ${summary.reminders.pendingCount} 条提醒未完成`;
  } catch (error) {
    elements["summary-detail"].textContent = `概览暂不可用：${error.message}`;
  }
}

async function loadPets() {
  const result = await fetchJson("/api/pets");
  pets = result.pets;
  elements["pet-select"].replaceChildren(...pets.map((pet) => {
    const option = document.createElement("option");
    option.value = pet.id;
    option.textContent = `${pet.displayName} · ${pet.kind === "builtin" ? "内置" : `V${pet.spriteVersionNumber}`}`;
    return option;
  }));
}

async function selectPet(petId) {
  try {
    await mutate("/api/pet/select", { petId });
    showToast("Pet 已切换");
  } catch (error) {
    showToast(error.message);
  }
}

async function sendCompanionMessage(event) {
  event.preventDefault();
  const text = elements["companion-input"].value.trim();
  if (!text) return;
  elements["companion-reply"].textContent = "宠物正在想…";
  try {
    const result = await mutate("/api/companion/chat", { text });
    elements["companion-reply"].textContent = result.reply || "我在听。";
    elements["companion-input"].value = "";
  } catch (error) {
    elements["companion-reply"].textContent = `暂时没能回复：${error.message}`;
  }
}

function renderDevices() {
  const usbDevices = devices.filter((device) => device.connected && device.transports.includes("usb"));
  elements["wifi-device-id"].replaceChildren(...(usbDevices.length
    ? usbDevices.map((device) => {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent = `${device.displayName} · USB 已连接`;
        return option;
      })
    : [Object.assign(document.createElement("option"), {
        value: "",
        textContent: "请先通过 USB 配对并保持连接",
      })]));
  elements["wifi-device-id"].disabled = usbDevices.length === 0;
  elements["provision-wifi"].disabled = usbDevices.length === 0;
  renderDesktopDisplay();
  if (!devices.length) {
    const empty = document.createElement("span");
    empty.textContent = "暂无已配对设备";
    elements["device-list"].replaceChildren(empty);
    return;
  }
  elements["device-list"].replaceChildren(...devices.map((device) => {
    const row = document.createElement("div");
    row.className = "device-row";
    const info = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = device.displayName;
    const status = document.createElement("small");
    status.textContent = device.connected ? `${device.primaryTransport.toUpperCase()} · 已连接` : "离线";
    const compatibility = document.createElement("span");
    compatibility.className = `device-status ${device.compatibility?.status || "unknown"}`;
    compatibility.textContent = {
      compatible: "兼容",
      degraded: "可用但需处理",
      incompatible: "不兼容",
    }[device.compatibility?.status] || "等待诊断";
    info.append(name, status, compatibility);
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.textContent = "撤销";
    revoke.addEventListener("click", () => revokeDevice(device.deviceId));
    row.append(info, revoke);
    return row;
  }));
}

function renderDesktopDisplay() {
  const selectedDeviceId = displayStatus.deviceId || elements["display-device-id"].value;
  const selectedDisplayId = displayStatus.displayId || elements["display-mac-id"].value;
  const eligibleDevices = devices.filter((device) =>
    device.connected &&
    device.transports.some((transport) => ["usb", "wifi"].includes(transport)) &&
    device.deviceInfo?.capabilities?.touch === true &&
    device.compatibility?.compatible !== false,
  );
  elements["display-device-id"].replaceChildren(...(eligibleDevices.length
    ? eligibleDevices.map((device) => {
        const transport = device.transports.includes("usb") ? "USB" : "Wi-Fi";
        return Object.assign(document.createElement("option"), {
          value: device.deviceId,
          textContent: `${device.displayName} · ${transport}`,
        });
      })
    : [Object.assign(document.createElement("option"), {
        value: "",
        textContent: "需要支持触控的 USB 或 Wi-Fi 连接",
      })]));
  if (eligibleDevices.some((device) => device.deviceId === selectedDeviceId)) {
    elements["display-device-id"].value = selectedDeviceId;
  }
  elements["display-mac-id"].replaceChildren(...(macDisplays.length
    ? macDisplays.map((display) => Object.assign(document.createElement("option"), {
        value: display.id,
        textContent: `${display.name} · ${display.width}×${display.height}`,
      }))
    : [Object.assign(document.createElement("option"), {
        value: "",
        textContent: "请先刷新显示器",
      })]));
  if (macDisplays.some((display) => display.id === selectedDisplayId)) {
    elements["display-mac-id"].value = selectedDisplayId;
  }

  const busy = ["starting", "stopping"].includes(displayStatus.state);
  const running = displayStatus.state === "running";
  elements["display-device-id"].disabled = running || busy || eligibleDevices.length === 0;
  elements["display-mac-id"].disabled = running || busy || macDisplays.length === 0;
  elements["display-fps"].disabled = running || busy;
  elements["display-refresh"].disabled = !displayStatus.available || busy || running;
  elements["display-start"].disabled = !displayStatus.available || busy || running ||
    !elements["display-device-id"].value || !elements["display-mac-id"].value;
  elements["display-stop"].disabled = !running;
  elements["display-status"].classList.toggle("failed", displayStatus.state === "failed");
  elements["display-status"].textContent = {
    idle: displayStatus.available ? "鼠标接入待命：刷新并选择 1280×720 虚拟显示器" : "当前系统不支持 Mac 鼠标接入",
    starting: "正在连接 Tab5 原生斯卡蒂界面…",
    running: `${displayStatus.displayName || "Mac 虚拟屏"} → ${displayStatus.deviceId || "Tab5"} · ${(displayStatus.transport || "").toUpperCase()} ${displayStatus.fps} Hz · 已发送 ${displayStatus.eventsSent || 0} 次鼠标更新${displayStatus.eventsDropped ? `，丢弃 ${displayStatus.eventsDropped} 次` : ""}`,
    stopping: "正在断开鼠标，斯卡蒂界面保持运行…",
    failed: `鼠标接入已停止：${displayStatus.error || "连接异常"}`,
  }[displayStatus.state] || "鼠标接入状态未知";
}

async function loadDesktopDisplay() {
  try {
    displayStatus = (await fetchJson("/api/display")).display;
    renderDesktopDisplay();
  } catch (error) {
    displayStatus = { ...displayStatus, available: false, state: "failed", error: error.message };
    renderDesktopDisplay();
  }
}

async function refreshMacDisplays() {
  try {
    elements["display-refresh"].disabled = true;
    const result = await mutate("/api/display/displays");
    macDisplays = result.displays;
    displayStatus = result.display;
    renderDesktopDisplay();
    showToast(macDisplays.length ? `找到 ${macDisplays.length} 块 Mac 显示器` : "没有找到 Mac 显示器");
  } catch (error) {
    showToast(error.message);
  } finally {
    renderDesktopDisplay();
  }
}

async function startDesktopDisplay() {
  const deviceId = elements["display-device-id"].value;
  const displayId = elements["display-mac-id"].value;
  const fps = Number(elements["display-fps"].value);
  if (!deviceId || !displayId || !Number.isInteger(fps)) {
    showToast("请选择 Tab5、1280×720 Mac 虚拟屏和鼠标采样率");
    return;
  }
  displayStatus = { ...displayStatus, state: "starting", error: null };
  renderDesktopDisplay();
  try {
    displayStatus = (await mutate("/api/display/start", { deviceId, displayId, fps })).display;
    renderDesktopDisplay();
    showToast("鼠标已接入 Tab5，斯卡蒂原生界面保持显示");
  } catch (error) {
    await loadDesktopDisplay();
    showToast(error.message);
  }
}

async function stopDesktopDisplay() {
  displayStatus = { ...displayStatus, state: "stopping" };
  renderDesktopDisplay();
  try {
    displayStatus = (await mutate("/api/display/stop")).display;
    renderDesktopDisplay();
    showToast("鼠标已断开，斯卡蒂界面继续运行");
  } catch (error) {
    await loadDesktopDisplay();
    showToast(error.message);
  }
}

async function loadDevices() {
  try {
    devices = (await fetchJson("/api/devices")).devices;
    renderDevices();
  } catch (error) {
    elements["device-list"].textContent = error.message;
  }
}

async function startPairing() {
  try {
    const result = await mutate("/api/devices/pairing");
    elements["pairing-code"].hidden = false;
    elements["pairing-code"].textContent = result.code;
    showToast("请在 5 分钟内到 Tab5 输入配对码");
  } catch (error) {
    showToast(error.message);
  }
}

async function provisionWifi() {
  const deviceId = elements["wifi-device-id"].value;
  const ssid = elements["wifi-ssid"].value.trim();
  const password = elements["wifi-password"].value;
  const bridgeHost = elements["bridge-host"].value.trim();
  const bridgePort = Number(elements["bridge-port"].value);
  if (!deviceId || !ssid || !bridgeHost || !Number.isInteger(bridgePort)) {
    showToast("请完整填写目标设备、Wi‑Fi 和电脑局域网地址");
    return;
  }
  try {
    await mutate("/api/devices/wifi", { deviceId, ssid, password, bridgeHost, bridgePort });
    elements["wifi-password"].value = "";
    showToast("Wi‑Fi 配置已写入，Tab5 正在重启");
  } catch (error) {
    showToast(error.message);
  }
}

async function revokeDevice(deviceId) {
  try {
    await mutate("/api/devices/revoke", { deviceId });
    await loadDevices();
    showToast("设备凭据已撤销");
  } catch (error) {
    showToast(error.message);
  }
}

function defaultReminderTime() {
  const due = new Date(Date.now() + 30 * 60_000);
  due.setSeconds(0, 0);
  const local = new Date(due.getTime() - due.getTimezoneOffset() * 60_000);
  elements["reminder-due"].value = local.toISOString().slice(0, 16);
}

function bindInteractions() {
  elements["pet-select"].addEventListener("change", (event) => selectPet(event.target.value));
  elements["focus-pause"].addEventListener("click", () => focusAction("pause"));
  elements["focus-resume"].addEventListener("click", () => focusAction("resume"));
  elements["focus-skip"].addEventListener("click", () => focusAction("skip"));
  elements["focus-stop"].addEventListener("click", () => focusAction("stop"));
  elements["reminder-form"].addEventListener("submit", createReminder);
  elements["companion-form"].addEventListener("submit", sendCompanionMessage);
  elements["calendar-toggle"].addEventListener("click", () => updateAssistantSetting(
    "calendarEnabled",
    !Boolean(snapshot?.assistant?.calendar?.enabled ?? assistantSettings?.calendarEnabled),
  ));
  elements["event-speech-toggle"].addEventListener("click", () => updateAssistantSetting(
    "eventSpeechEnabled",
    !(snapshot?.assistant?.eventSpeechEnabled ?? assistantSettings?.eventSpeechEnabled),
  ));
  elements["voice-reminder-toggle"].addEventListener("click", () => updateAssistantSetting(
    "voiceReminderEnabled",
    !(snapshot?.assistant?.voiceReminderEnabled ?? assistantSettings?.voiceReminderEnabled),
  ));
  elements["care-toggle"].addEventListener("click", toggleCare);
  elements["care-save"].addEventListener("click", saveCareSettings);
  elements["care-observe-now"].addEventListener("click", observeNow);
  elements["care-stop"].addEventListener("click", stopCareConversation);
  elements["home-info-save"].addEventListener("click", saveHomeInformationSettings);
  elements["weather-auto-location"].addEventListener("change", syncWeatherLocationInputs);
  elements["start-pairing"].addEventListener("click", startPairing);
  elements["provision-wifi"].addEventListener("click", provisionWifi);
  elements["display-refresh"].addEventListener("click", refreshMacDisplays);
  elements["display-start"].addEventListener("click", startDesktopDisplay);
  elements["display-stop"].addEventListener("click", stopDesktopDisplay);
}

function connectEvents() {
  const events = new EventSource("/api/events");
  events.addEventListener("snapshot", (event) => renderSnapshot(JSON.parse(event.data)));
  events.addEventListener("error", () => {
    elements["bridge-status"].classList.remove("connected");
    elements["bridge-status"].querySelector("span").textContent = "正在重连";
  });
}

async function init() {
  elements["care-action-list"].replaceChildren(...Object.entries(CARE_ACTION_LABELS).map(([name, label]) => {
    const wrapper = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = name;
    wrapper.append(checkbox, document.createTextNode(label));
    return wrapper;
  }));
  bindInteractions();
  defaultReminderTime();
  elements["bridge-host"].value = ["localhost", "127.0.0.1", "::1"].includes(location.hostname)
    ? ""
    : location.hostname;
  try {
    csrfToken = (await fetchJson("/api/session")).csrfToken;
    await Promise.all([loadPets(), loadSettings(), loadReminders(), loadScenes(), loadDevices(), loadDesktopDisplay()]);
    renderSnapshot(await fetchJson("/api/snapshot"));
    await loadSummary();
    connectEvents();
    setInterval(() => renderFocus(snapshot?.assistant?.focus), 1_000);
    setInterval(loadDevices, 10_000);
    setInterval(loadDesktopDisplay, 3_000);
    setInterval(loadSummary, 60_000);
  } catch (error) {
    showToast(`初始化失败：${error.message}`);
  }
}

init();
