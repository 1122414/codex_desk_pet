import { CodexBridge } from "./codex-bridge.js";
import { AssistantIntentAgent } from "./assistant-intent-agent.js";
import { CareAgent } from "./care-agent.js";
import { CareActionService } from "./care-action-service.js";
import { CareMemoryRepository } from "./care-memory-repository.js";
import { CodexConversation } from "./codex-conversation.js";
import { DeviceCredentialRepository } from "./device-credential-repository.js";
import { DeviceHub } from "./device-hub.js";
import { DeviceWebSocketServer } from "./device-websocket-server.js";
import { DeepSeekConversation } from "./deepseek-conversation.js";
import { DeskStore } from "./desk-store.js";
import { DeskHttpServer } from "./http-server.js";
import { TideService } from "./tide/service.js";
import { hasBrowser } from "./tide/browser.js";
import { Friendship } from "./friends/service.js";
import { HookApprovalBroker } from "./hook-approval-broker.js";
import { HookTokenRepository } from "./hook-token-repository.js";
import { FocusRepository } from "./focus-repository.js";
import { FocusService } from "./focus-service.js";
import { ReminderRepository } from "./reminder-repository.js";
import { ReminderScheduler } from "./reminder-scheduler.js";
import { SceneExecutionRepository } from "./scene-execution-repository.js";
import { SceneService } from "./scene-service.js";
import { DailySummaryService } from "./daily-summary-service.js";
import { DesktopInformationService } from "./desktop-information-service.js";
import { DesktopDisplayService } from "./desktop-display-service.js";
import { HomeInformationService } from "./home-information-service.js";
import { MacosLocationProvider } from "./macos-location-provider.js";
import { MacosCalendarReader } from "./macos-calendar-reader.js";
import { MacosScreenCapture } from "./macos-screen-capture.js";
import { PetCatalog } from "./pet-catalog.js";
import { PetAgent } from "./pet-agent.js";
import { SettingsRepository } from "./settings-repository.js";
import { MacBleDeviceManager } from "./transports/macos-ble-device-manager.js";
import { MacosCareActions } from "./macos-care-actions.js";
import { ObservationScheduler } from "./observation-scheduler.js";
import { UsbDeviceManager } from "./transports/usb-cdc-transport.js";
import {
  FallbackTranscriber,
  LocalWhisperTranscriber,
  WhisperServerTranscriber,
} from "./local-whisper-transcriber.js";
import { MacosSpeechSynthesizer } from "./macos-speech-synthesizer.js";
import { FallbackSpeechSynthesizer, NeuralSpeechSynthesizer } from "./neural-speech-synthesizer.js";
import { VoiceAgent } from "./voice-agent.js";
import { VisionAgent } from "./vision-agent.js";

const mode = process.env.CODEX_DESK_MODE ?? "direct";
if (!new Set(["direct", "daemon", "disabled", "mock"]).has(mode)) {
  throw new Error("CODEX_DESK_MODE must be direct, daemon, disabled, or mock");
}
const aiConversation = new DeepSeekConversation();
const aiConfigured = mode === "mock" || Boolean(aiConversation.apiKey);

const catalog = new PetCatalog();
catalog.onWarning = (message) => console.warn(message);
await catalog.refresh();

const settings = new SettingsRepository();
const saved = await settings.load();
const selectedPetId = catalog.has(saved.selectedPetId) ? saved.selectedPetId : "codex-core";
const store = new DeskStore({
  selectedPetId,
  assistant: saved.assistant,
  care: { enabled: saved.care.enabled },
  capabilities: {
    approvalDecisions: ["accept", "decline"],
    petSelection: catalog.list().length > 0,
    sound: true,
    companionChat: aiConfigured,
    companionCommands: true,
    threadConversation: false,
    deskAssistant: false,
  },
});
const focusService = new FocusService({
  repository: new FocusRepository(),
  settings,
  store,
});
focusService.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[focus] ${message}`);
});
try {
  await focusService.start();
} catch (error) {
  console.warn(`Focus service is unavailable: ${error.message}`);
}
const reminderScheduler = new ReminderScheduler({
  repository: new ReminderRepository(),
  store,
});
reminderScheduler.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[reminder] ${message}`);
});
try {
  await reminderScheduler.start();
} catch (error) {
  console.warn(`Reminder service is unavailable: ${error.message}`);
}
const dailySummaryService = new DailySummaryService({
  reader: new MacosCalendarReader(),
  settings,
  store,
  focusService,
  reminderScheduler,
});
dailySummaryService.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[calendar] ${message}`);
});
try {
  await dailySummaryService.start();
} catch (error) {
  console.warn(`Calendar service is unavailable: ${error.message}`);
  store.setAssistant({
    calendar: {
      enabled: saved.assistant.calendarEnabled,
      status: "failed",
      nextEvent: null,
      allDayCount: 0,
      error: error.message,
      updatedAt: Date.now(),
    },
  });
}
const homeInformationService = new HomeInformationService({
  settings,
  store,
  locationProvider: new MacosLocationProvider(),
});
homeInformationService.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[home-information] ${message}`);
});
try {
  await homeInformationService.start();
} catch (error) {
  console.warn(`Home information service is unavailable: ${error.message}`);
}
const desktopInformationService = new DesktopInformationService({ store });
desktopInformationService.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[desktop-information] ${message}`);
});
try {
  await desktopInformationService.start();
} catch (error) {
  console.warn(`Desktop information service is unavailable: ${error.message}`);
}
const careMemory = new CareMemoryRepository();
const refreshCareMemory = (memory) => store.setCareMemory(memory);
careMemory.on("diagnostic", ({ message }) => console.warn(`[care-memory] ${message}`));
careMemory.on("change", refreshCareMemory);
try {
  refreshCareMemory(await careMemory.load());
} catch (error) {
  console.warn(`Care memory is unavailable: ${error.message}`);
  store.setCare({ status: "failed", error: error.message });
}
const hookApprovalBroker = new HookApprovalBroker({ store });
const bridge = new CodexBridge({ store, mode, hookApprovalBroker });
bridge.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[codex] ${message}`);
});

if (mode !== "disabled") {
  try {
    await bridge.start();
  } catch (error) {
    console.warn(`Codex bridge is unavailable: ${error.message}`);
  }
} else {
  store.setConnection({ status: "disconnected", mode: "disabled", error: null });
  console.log("Codex work-status integration is disabled");
}

const credentials = new DeviceCredentialRepository();
const hookToken = await new HookTokenRepository().loadOrCreate();
const commandConversation = new CodexConversation({ bridge });
const assistantIntentAgent = new AssistantIntentAgent({ conversation: aiConversation });
const petAgent = new PetAgent({
  bridge,
  store,
  conversation: aiConversation,
  commandConversation,
});
void petAgent.warmChat().catch(() => {});
const careAgent = new CareAgent({
  bridge,
  store,
  settings,
  memory: careMemory,
  conversation: aiConversation,
});
const neuralSpeechSynthesizer = new NeuralSpeechSynthesizer();
void neuralSpeechSynthesizer.start().catch(() => {});
const speechSynthesizer = new FallbackSpeechSynthesizer({
  primary: neuralSpeechSynthesizer,
  fallback: new MacosSpeechSynthesizer(),
});
const whisperServerTranscriber = new WhisperServerTranscriber();
const transcriber = new FallbackTranscriber({
  primary: whisperServerTranscriber,
  fallback: new LocalWhisperTranscriber(),
});
const transcriberStart = transcriber.start().catch(() => {});
const voiceAgent = new VoiceAgent({
  store,
  petAgent,
  careAgent,
  settings,
  transcriber,
  speechSynthesizer,
  assistantIntentAgent,
  reminderScheduler,
});
const visionAgent = new VisionAgent({ store, careAgent, settings });
const macosCareActions = new MacosCareActions({ settings });
let deviceHub = null;
const sceneService = new SceneService({
  repository: new SceneExecutionRepository(),
  settings,
  macosActions: macosCareActions,
  deviceActions: {
    setBrightness: (deviceId, value) => deviceHub.setDeviceBrightness(deviceId, value),
    setVolume: (deviceId, value) => deviceHub.setDeviceVolume(deviceId, value),
  },
  focusService,
  store,
});
sceneService.on("completed", (execution) => {
  if (process.env.CODEX_DESK_DEBUG === "1") {
    console.log(`[scene] ${execution.sceneId} ${execution.status}`);
  }
});
try {
  await sceneService.start();
} catch (error) {
  console.warn(`Scene service is unavailable: ${error.message}`);
}
deviceHub = new DeviceHub({
  store,
  bridge,
  catalog,
  settings,
  credentials,
  voiceAgent,
  petAgent,
  visionAgent,
  focusService,
  reminderScheduler,
  sceneService,
  desktopInformationService,
});
const observationScheduler = new ObservationScheduler({
  store,
  settings,
  selectDevice: () => deviceHub.primaryCameraDeviceId(),
  capture: (deviceId, options) => deviceHub.requestCameraCapture(deviceId, options),
});
const careActionService = new CareActionService({
  settings,
  deviceActions: {
    setBrightness: (deviceId, value) =>
      deviceHub.setDeviceBrightness(deviceId, value),
    setVolume: (deviceId, value) =>
      deviceHub.setDeviceVolume(deviceId, value),
  },
  macosActions: macosCareActions,
  observationScheduler,
});
careActionService.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[care-action] ${message}`);
});
careAgent.setActionService(careActionService);
let transcriberReady = false;
const refreshRuntimeCapabilities = () => {
  const connectedDevices = deviceHub.listDevices().filter((device) => device.connected);
  const transports = [...new Set(connectedDevices.flatMap((device) => device.transports))];
  const highBandwidthReady = transports.some((transport) => ["usb", "wifi"].includes(transport));
  store.setRuntimeCapabilities({
    transports,
    voice: aiConfigured && transcriberReady && highBandwidthReady,
    vision: aiConfigured && aiConversation.supportsVision && deviceHub.primaryCameraDeviceId() !== null,
    companionChat: aiConfigured,
  });
};
const refreshObservationAvailability = () => {
  observationScheduler.setAvailable(
    aiConfigured && aiConversation.supportsVision && deviceHub.primaryCameraDeviceId() !== null,
  );
  refreshRuntimeCapabilities();
};
const handleCameraCaptureResult = (result) => {
  observationScheduler.handleCaptureResult(result);
};
const recordAcceptanceEvent = (event) => {
  careMemory.appendEvent(event).catch((error) => {
    if (process.env.CODEX_DESK_DEBUG === "1") {
      console.warn(`[care-memory] ${error.message}`);
    }
  });
};
const handleDeviceConnected = (details) => {
  refreshObservationAvailability();
  recordAcceptanceEvent({
    type: "device.connected",
    deviceId: details.deviceId,
    summary: `${details.transport} 已连接`,
    data: { transport: details.transport },
  });
};
const handleDeviceDisconnected = (details) => {
  refreshObservationAvailability();
  recordAcceptanceEvent({
    type: "device.disconnected",
    deviceId: details.deviceId,
    summary: `${details.transport} 已断开`,
    data: { transport: details.transport, reason: details.reason },
  });
};
const handleCaptureRequested = (details) => {
  recordAcceptanceEvent({
    type: "observation.requested",
    deviceId: details.deviceId,
    summary: details.reason,
    data: {
      reason: details.reason,
      transport: details.transport ?? null,
      commandId: details.commandId ?? null,
    },
  });
};
const handleCaptureFailed = (details) => {
  recordAcceptanceEvent({
    type: "observation.failed",
    deviceId: details.deviceId ?? null,
    summary: String(details.error || "摄像头观察失败").slice(0, 500),
  });
};
deviceHub.on("deviceConnected", handleDeviceConnected);
deviceHub.on("deviceDisconnected", handleDeviceDisconnected);
deviceHub.on("cameraCaptureResult", handleCameraCaptureResult);
observationScheduler.on("captureRequested", handleCaptureRequested);
observationScheduler.on("captureFailed", handleCaptureFailed);
deviceHub.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[device] ${message}`);
});
await deviceHub.start();
const desktopDisplayService = new DesktopDisplayService({
  hub: deviceHub,
  captureProvider: new MacosScreenCapture(),
});
desktopDisplayService.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[display] ${message}`);
});
refreshObservationAvailability();
void transcriberStart.then(async () => {
  transcriberReady = await transcriber.available().catch(() => false);
  refreshRuntimeCapabilities();
});
await observationScheduler.start();

const deviceServer = new DeviceWebSocketServer({ hub: deviceHub });
const deviceAddress = await deviceServer.listen({
  host: process.env.CODEX_DESK_DEVICE_HOST ?? "127.0.0.1",
  port: Number(process.env.CODEX_DESK_DEVICE_PORT ?? 4318),
});
const usbManager = new UsbDeviceManager({
  hub: deviceHub,
  explicitPaths: (process.env.CODEX_DESK_USB_PORT ?? "").split(",").map((value) => value.trim()).filter(Boolean),
  autoDiscover: process.env.CODEX_DESK_USB_AUTO === "1",
});
usbManager.on("diagnostic", (message) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[usb] ${message}`);
});
usbManager.on("attached", (devicePath) => {
  if (process.env.CODEX_DESK_DEBUG === "1") console.warn(`[usb] attached ${devicePath}`);
});
await usbManager.start();
const bleManager = new MacBleDeviceManager({
  hub: deviceHub,
  enabled: process.platform === "darwin" && process.env.CODEX_DESK_BLE !== "0",
});
bleManager.on("diagnostic", (message) => {
  console.warn(`[ble] ${message}`);
});
bleManager.on("state", (state) => {
  console.log(`[ble] state ${state}`);
});
bleManager.on("attached", ({ id, name }) => {
  console.log(`[ble] attached ${name} (${id})`);
});
bleManager.on("detached", ({ id, reason }) => {
  console.warn(`[ble] detached ${id ?? "unknown"}: ${reason ?? "disconnected"}`);
});
await bleManager.start();

let tide = null;
let friendship = null;
if (mode !== "mock") {
  const inbox = new TideService({ store, requireBoard: true, capabilities: async () => ({ model: false, browser: await hasBrowser() }) });
  try {
    await inbox.start();
    tide = inbox;
  } catch {
    await inbox.close();
    console.warn("本机信箱未启动，已保留原文件");
  }
  if (tide) {
    try {
      friendship = new Friendship({ hub: deviceHub, tide });
      tide.friendship = friendship;
      friendship.start();
    } catch {
      console.warn("好友联动未启动，请检查本机目录权限和 Node 版本");
    }
  }
}
const server = new DeskHttpServer({
  store,
  tide,
  bridge,
  catalog,
  settings,
  deviceHub,
  hookToken,
  hookApprovalBroker,
  petAgent,
  careAgent,
  voiceAgent,
  observationScheduler,
  careMemory,
  focusService,
  reminderScheduler,
  dailySummaryService,
  homeInformationService,
  sceneService,
  desktopDisplayService,
});
server.onError = (error) => console.error(error);
const address = await server.listen({ port: Number(process.env.PORT ?? 4317) });
console.log(`Codex Desk Buddy is running at http://127.0.0.1:${address.port}`);
console.log(`Device WebSocket is listening at ws://${deviceAddress.address}:${deviceAddress.port}/device/ws`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await friendship?.close();
  await tide?.close();
  hookApprovalBroker.close();
  await voiceAgent.close();
  await speechSynthesizer.close();
  await transcriber.close();
  visionAgent.close();
  careAgent.close();
  petAgent.close();
  aiConversation.close();
  commandConversation.close();
  await server.close();
  await desktopDisplayService.close();
  await deviceServer.close();
  await bleManager.close();
  await usbManager.close();
  observationScheduler.stop();
  careActionService.close();
  sceneService.close();
  desktopInformationService.close();
  homeInformationService.close();
  dailySummaryService.close();
  focusService.close();
  reminderScheduler.close();
  deviceHub.off("deviceConnected", handleDeviceConnected);
  deviceHub.off("deviceDisconnected", handleDeviceDisconnected);
  deviceHub.off("cameraCaptureResult", handleCameraCaptureResult);
  observationScheduler.off("captureRequested", handleCaptureRequested);
  observationScheduler.off("captureFailed", handleCaptureFailed);
  await deviceHub.close();
  careMemory.off("change", refreshCareMemory);
  await careMemory.close();
  await bridge.stop();
}

process.on("SIGINT", () => shutdown().finally(() => process.exit(0)));
process.on("SIGTERM", () => shutdown().finally(() => process.exit(0)));
