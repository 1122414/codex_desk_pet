import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const coreDirectory = path.join(root, "firmware", "lib", "codex_core", "src");
const testSource = path.join(root, "firmware", "test_native", "main.cpp");
const temporary = await mkdtemp(path.join(os.tmpdir(), "codex-desk-firmware-"));
const executable = path.join(temporary, "firmware-core-tests");

try {
  const platformIo = await readFile(
    path.join(root, "firmware", "platformio.ini"),
    "utf8",
  );
  if (!platformIo.includes("-DCORE_DEBUG_LEVEL=0")) {
    throw new Error(
      "USB CDC 同时承载设备协议，固件必须使用 CORE_DEBUG_LEVEL=0，避免日志破坏 JSON 报文",
    );
  }
  const usbTransport = await readFile(
    path.join(root, "firmware", "src", "transports", "usb_transport.cpp"),
    "utf8",
  );
  if (!usbTransport.includes("void UsbTransport::prepareSerialBuffers()") ||
      !usbTransport.includes("Serial.setTxBufferSize(kMaximumLineBytes + 1U)")) {
    throw new Error(
      "USB CDC 发送缓冲必须容纳完整协议帧和换行符，避免握手 JSON 被截断",
    );
  }
  if (!usbTransport.includes("host_activity_ || Serial.isConnected()")) {
    throw new Error(
      "ESP32-P4 USB 协议必须结合实际主机流量判断 CDC 已连接",
    );
  }
  const firmwareAppSource = await readFile(
    path.join(root, "firmware", "src", "firmware_app.cpp"),
    "utf8",
  );
  if (
    !firmwareAppSource.includes("kUsbCdcBaudRate = 921'600") ||
    !firmwareAppSource.includes("Serial.begin(kUsbCdcBaudRate)")
  ) {
    throw new Error("Tab5 USB CDC 必须使用足以承载副屏 JPEG 的 921600 速率");
  }
  if (
    !usbTransport.includes("wake_requested_ = true") ||
    !usbTransport.includes("consumeWakeRequest")
  ) {
    throw new Error(
      "ESP32-P4 USB 协议必须响应 Bridge 空行唤醒，确保刷写后无需重新插线也能握手",
    );
  }
  if (
    !usbTransport.includes('constexpr char kBinaryMagic[] = "CDUC";') ||
    !usbTransport.includes("binary_handler_(binary_buffer_, binary_total_bytes_)") ||
    !usbTransport.includes("MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT") ||
    !usbTransport.includes("Every bounded chunk returns")
  ) {
    throw new Error("Tab5 USB 副屏必须使用可重组小包与有边界的 PSRAM 缓冲");
  }
  const tab5Ui = await readFile(
    path.join(root, "firmware", "src", "tab5_ui.cpp"),
    "utf8",
  );
  if (
    !tab5Ui.includes('"/bundled-pet/r%uf%u.rgb565z"') ||
    tab5Ui.includes("drawPng(")
  ) {
    throw new Error(
      "Tab5 内置 Pet 必须使用预解码友好的压缩 RGB565 帧，避免 PNG 解码阻塞主循环",
    );
  }
  if (
    !tab5Ui.includes("canvas_.setPsram(true)") ||
    !tab5Ui.includes("canvas_.pushSprite(0, 0)")
  ) {
    throw new Error("Tab5 必须使用 PSRAM 双缓冲整帧提交，避免可见闪烁");
  }
  if (
    !tab5Ui.includes("constexpr std::uint8_t kDefaultSpeakerVolume = 102;") ||
    !tab5Ui.includes("M5.Speaker.setVolume(kDefaultSpeakerVolume);")
  ) {
    throw new Error("Tab5 默认扬声器音量必须使用一致的 40% 原始值");
  }
  if (
    !tab5Ui.includes(
      "normal_screen_rendered_ && fingerprint == rendered_fingerprint_",
    )
  ) {
    throw new Error("Tab5 必须跳过内容未变化的整屏提交，避免周期性闪烁");
  }
  if (
    !tab5Ui.includes("frame_index == rendered_pet_frame_index_") ||
    !tab5Ui.includes("pushCanvasRegion(kPetSpriteArea)")
  ) {
    throw new Error("Tab5 动画帧必须局部提交，不能被静态界面缓存跳过");
  }
  if (
    !tab5Ui.includes("UiAction{UiActionType::VoiceStart, \"phone\"}") ||
    !tab5Ui.includes("UiAction{UiActionType::VoiceEndCall, {}}") ||
    !tab5Ui.includes('phone_call_active_ ? "挂断" : "呼叫"')
  ) {
    throw new Error("Tab5 通话按钮必须能发起连续对话，并明确提供挂断操作");
  }
  if (
    !tab5Ui.includes("if (phone_call_active_) {") ||
    !tab5Ui.includes("drawHome(snapshot, now_ms);") ||
    !tab5Ui.includes("drawWorkStatusPage(snapshot);") ||
    !tab5Ui.includes("setSpeechPlaybackActive") ||
    !tab5Ui.includes("speech_playback_active_ && normal_screen_rendered_")
  ) {
    throw new Error("Tab5 必须提供陪伴首页与独立工作状态页，并在播放远程语音时保护已完成画面");
  }
  if (
    !tab5Ui.includes("drawFocusPage(snapshot, now_ms)") ||
    !tab5Ui.includes("drawRecordPage(snapshot, now_ms)") ||
    !tab5Ui.includes("drawScenesPage(snapshot)") ||
    !tab5Ui.includes("drawMorePage(snapshot)") ||
    !tab5Ui.includes("pushCanvasRegion(kFocusCountdownArea)") ||
    !tab5Ui.includes("snapshot.assistant.event.present")
  ) {
    throw new Error("Tab5 v0.5 必须提供专注、速记、场景、更多和高优先级事件界面");
  }
  if (
    !tab5Ui.includes("drawMusicPage(snapshot, now_ms)") ||
    !tab5Ui.includes("drawClipboardPage(snapshot)") ||
    !tab5Ui.includes("drawMacStatusPage(snapshot)") ||
    !tab5Ui.includes("drawNotificationsPage(snapshot)") ||
    !tab5Ui.includes("drawThemeCardFrame(track_card)") ||
    !tab5Ui.includes("drawThemeCardFrame(lyric_card)") ||
    !tab5Ui.includes('"剪贴板中转站"') ||
    !tab5Ui.includes('clipboard.source == "tiez"') ||
    !tab5Ui.includes("kClipboardListArea") ||
    !tab5Ui.includes("clipboard_thumbnail_transfer_") ||
    !tab5Ui.includes('drawPageHeader("Mac 状态面板"') ||
    !tab5Ui.includes('drawPageHeader("通知摘要"')
  ) {
    throw new Error("Tab5 更多页必须提供音乐歌词、剪贴板、Mac 状态与通知摘要四项工具");
  }
  if (
    !tab5Ui.includes("kClipboardScrollFrameIntervalMs = 33") ||
    !tab5Ui.includes("drawClipboardViewport(snapshot, false)") ||
    !tab5Ui.includes("pushClipboardViewport()") ||
    !tab5Ui.includes("pushCanvasRegion(kClipboardViewportLeft)") ||
    !tab5Ui.includes("pushCanvasRegion(kClipboardViewportRight)")
  ) {
    throw new Error("Tab5 剪贴板滚动必须合并到 30 FPS 并仅提交列表区域");
  }
  const homeSource = tab5Ui.slice(
    tab5Ui.indexOf("void Tab5Ui::drawHome("),
    tab5Ui.indexOf("void Tab5Ui::drawFocusPage("),
  );
  if (
    !homeSource.includes("drawQuota(snapshot);") ||
    !tab5Ui.includes('canvas_.drawString("CODEX 本周额度"') ||
    !tab5Ui.includes('String reset_label = "重置时间 ";') ||
    !tab5Ui.includes("snapshot.quota.resets_at * 1'000ULL")
  ) {
    throw new Error("Tab5 主界面必须常驻显示 Codex 周额度与本地重置时间");
  }
  const bundledPetDirectory = path.join(
    root,
    "firmware",
    "data",
    "bundled-pet",
  );
  const bundledPetFrames = (await readdir(bundledPetDirectory))
    .filter((file) => /^r[0-8]f[01]\.rgb565z$/.test(file))
    .sort();
  if (bundledPetFrames.length !== 18) {
    throw new Error("Tab5 内置 Pet 必须包含 18 帧压缩 RGB565 资源");
  }
  for (const frame of bundledPetFrames) {
    const packed = await readFile(path.join(bundledPetDirectory, frame));
    if (
      packed.length < 16 ||
      packed.subarray(0, 4).toString("ascii") !== "CPZ2"
    ) {
      throw new Error(`Tab5 内置 Pet 压缩帧格式无效：${frame}`);
    }
    const data = inflateSync(packed.subarray(8));
    if (
      data.length !== packed.readUInt32LE(4) ||
      data.length !== 192 * 208 * 2
    ) {
      throw new Error(`Tab5 内置 Pet 帧格式无效：${frame}`);
    }
  }
  const themeDirectory = path.join(root, "firmware", "data", "themes");
  const expectedThemes = [
    "abyssal-hunt.jpg",
    "crimson-theater.jpg",
    "tidal-sanctuary.jpg",
    "tidal-smile.jpg",
  ];
  const themeAssets = (await readdir(themeDirectory))
    .filter((file) => file.endsWith(".jpg"))
    .sort();
  if (JSON.stringify(themeAssets) !== JSON.stringify(expectedThemes)) {
    throw new Error("Tab5 必须包含三套定时主题底图与潮汐圣庭完成态");
  }
  for (const theme of themeAssets) {
    const assetPath = path.join(themeDirectory, theme);
    const metadata = await sharp(assetPath).metadata();
    if (
      metadata.format !== "jpeg" ||
      metadata.width !== 420 ||
      metadata.height !== 648 ||
      metadata.isProgressive
    ) {
      throw new Error(
        `Tab5 主题底图必须是 420×648 的 baseline JPEG：${theme}`,
      );
    }
  }
  let spiffsAssetBytes = 0;
  for (const directory of [bundledPetDirectory, themeDirectory]) {
    for (const file of await readdir(directory)) {
      spiffsAssetBytes += (await readFile(path.join(directory, file))).length;
    }
  }
  if (spiffsAssetBytes > 540 * 1024) {
    throw new Error("Tab5 内置主题与 Pet 资源超过 SPIFFS 安全容量");
  }
  if (
    !tab5Ui.includes("themeForSnapshot(snapshot, now_ms)") ||
    !tab5Ui.includes("pushCanvasRegion(kThemeSceneArea)") ||
    !tab5Ui.includes('"/themes/tidal-smile.jpg"') ||
    !tab5Ui.includes('canvas_.drawString("天气"') ||
    !tab5Ui.includes('canvas_.drawString("今日一句"') ||
    !tab5Ui.includes("formatQuoteForDisplay(quote.text)") ||
    tab5Ui.includes('drawActionButton(kHomeFocusButton') ||
    tab5Ui.includes('drawActionButton(kHomeRecordButton')
  ) {
    throw new Error("Tab5 首页必须使用定时主题、天气与今日一句大卡片");
  }
  const firmwareApp = await readFile(
    path.join(root, "firmware", "src", "firmware_app.cpp"),
    "utf8",
  );
  if (
    !firmwareApp.includes("action.value == \"phone\"") ||
    !firmwareApp.includes("voice_.start(") ||
    !firmwareApp.includes("ui_.setPhoneCallActive(phone_call_active_)") ||
    !firmwareApp.includes("startPendingPhoneListening()")
  ) {
    throw new Error("Tab5 必须提供一来一回的连续通话与明确的挂断状态");
  }
  const deviceAudio = await readFile(
    path.join(root, "firmware", "src", "device_audio.cpp"),
    "utf8",
  );
  if (
    !deviceAudio.includes("bool DeviceAudio::beginRemoteSpeech(") ||
    !deviceAudio.includes("bool DeviceAudio::enqueueRemoteSpeech(") ||
    !deviceAudio.includes("bool DeviceAudio::finishRemoteSpeech(") ||
    !deviceAudio.includes("constexpr std::uint32_t kRemoteAudioIdleTimeoutMs = 5'000;") ||
    !firmwareApp.includes('event == "voice.audio.chunk"') ||
    !firmwareApp.includes('event == "voice.audio.end"') ||
    !firmwareApp.includes("payload[\"sampleRate\"] != DeviceAudio::kRemoteSampleRate")
  ) {
    throw new Error("Tab5 必须只接收校验后的本机女声音频流，并在中断时自行收尾");
  }
  if (
    !deviceAudio.includes("kRemoteAudioQueueDepth = 12") ||
    !deviceAudio.includes("kRemoteAudioPrebufferChunks = 3") ||
    !deviceAudio.includes("kRemoteAudioPrebufferTimeoutMs = 350") ||
    !deviceAudio.includes("bool playback_failed = false") ||
    !deviceAudio.includes("kAudioTaskStackBytes = 12'288") ||
    !deviceAudio.includes("remote_playback_buffers_") ||
    deviceAudio.includes("std::array<RemoteAudioChunk, 3> buffers{}") ||
    !firmwareApp.includes("remote_speech_samples_")
  ) {
    throw new Error("Tab5 本机女声音频必须预缓冲、避免任务栈峰值并在播放失败时完成清理");
  }
  const deviceVoice = await readFile(
    path.join(root, "firmware", "src", "device_voice.cpp"),
    "utf8",
  );
  const maximumDurationIndex = deviceVoice.indexOf(
    "elapsed(now_ms, recording_started_at_ms_, maximum_duration_ms_)",
  );
  const microphonePendingIndex = deviceVoice.indexOf(
    "M5.Mic.isRecording() != 0",
  );
  if (
    maximumDurationIndex === -1 ||
    microphonePendingIndex === -1 ||
    maximumDurationIndex > microphonePendingIndex ||
    deviceVoice.includes("kChunkTimeoutMs")
  ) {
    throw new Error("Tab5 语音必须在麦克风分块未完成时仍执行总时长兜底，且不能短超时误结束");
  }
  if (!deviceVoice.includes("kPhoneSilenceDurationMs = 1'000")) {
    throw new Error("Tab5 电话模式必须在一秒静音后及时交给斯卡蒂回复");
  }
  const deviceProtocol = await readFile(
    path.join(root, "firmware", "src", "device_protocol.cpp"),
    "utf8",
  );
  if (
    !deviceProtocol.includes("void DeviceProtocolClient::noteDesktopFrameAccepted(") ||
    !deviceProtocol.includes("last_received_at_ = now_ms;") ||
    !deviceProtocol.includes("kDesktopFrameHeartbeatIntervalMs") ||
    !firmwareAppSource.includes("desktop_display_.lastFrameId()") ||
    !firmwareAppSource.includes("client.reportDesktopFrameRejected(error, millis());") ||
    !deviceProtocol.includes('payload["code"] = "DISPLAY_FRAME_REJECTED";') ||
    !deviceProtocol.includes('error = "DISPLAY_FRAME_TAG_MISMATCH_F";') ||
    !deviceProtocol.includes("sha256Prefix(frame, frame_bytes)") ||
    !deviceProtocol.includes('error = "DISPLAY_FRAME_DECRYPT_ENGINE_FAILED_"') ||
    !deviceProtocol.includes('error = "INVALID_DISPLAY_FRAME_METADATA";') ||
    !deviceProtocol.includes("kDesktopFrameNonceOffset = 28") ||
    !deviceProtocol.includes("kDesktopFrameHeaderBytes = 56") ||
    !deviceProtocol.includes("GcmChunkBuffers gcm_chunk_buffers;") ||
    !deviceProtocol.includes("mbedtls_gcm_update(") ||
    deviceProtocol.includes("mbedtls_gcm_crypt_and_tag(") ||
    deviceProtocol.split("transformed = transformGcmChunks(").length !== 2 ||
    !deviceProtocol.includes("controlGcmEncrypt(") ||
    !deviceProtocol.includes("controlGcmDecrypt(") ||
    !deviceProtocol.includes("heartbeat_attempts_.due(now_ms, last_sent_at_, kHeartbeatIntervalMs)")
  ) {
    throw new Error("认证 USB 副屏帧必须刷新存活状态并回报受限的拒绝原因");
  }
  const protocolCrypto = await readFile(path.join(root, "firmware", "src", "protocol_crypto.cpp"), "utf8");
  if (!platformIo.includes("-Wl,--wrap=esp_aes_crypt_ecb") ||
      !protocolCrypto.includes("mbedtls_gcm_crypt_and_tag_soft(") ||
      !protocolCrypto.includes("mbedtls_gcm_auth_decrypt_soft(") ||
      !protocolCrypto.includes("owner == nullptr || owner != xTaskGetCurrentTaskHandle()") ||
      !protocolCrypto.includes("esp_aes_acquire_hardware();") ||
      !protocolCrypto.includes("esp_aes_release_hardware();") ||
      !protocolCrypto.includes("ets_aes_setkey_enc(context->key, AES256)") ||
      !protocolCrypto.includes("MBEDTLS_ERR_GCM_AUTH_FAILED") ||
      !protocolCrypto.includes("protocolPollingAesBlocks() > before")) {
    throw new Error("控制消息必须使用受任务范围和硬件锁保护的无 DMA AES，并执行已知向量及篡改自检");
  }
  const voiceAudioStart = deviceProtocol.indexOf(
    "bool DeviceProtocolClient::sendVoiceAudio(",
  );
  const voiceStopStart = deviceProtocol.indexOf(
    "bool DeviceProtocolClient::sendVoiceStop(",
  );
  const voiceAudio = deviceProtocol.slice(voiceAudioStart, voiceStopStart);
  if (
    voiceAudioStart === -1 ||
    voiceStopStart === -1 ||
    !voiceAudio.includes('sendEnvelope(\n      "event",') ||
    voiceAudio.includes("false)")
  ) {
    throw new Error("Tab5 语音音频事件必须使用递增的可靠序号，不能让后续音频或停止消息被判重");
  }
  if (
    !deviceProtocol.includes('"assistant.voice.start"') ||
    !deviceProtocol.includes('"focus." + action') ||
    !deviceProtocol.includes('"reminder." + action') ||
    !deviceProtocol.includes('"scene.run"') ||
    !deviceProtocol.includes('"media.control"') ||
    !deviceProtocol.includes('"clipboard.copy"') ||
    !deviceProtocol.includes('payload["assistant"].is<JsonObjectConst>()') ||
    !deviceVoice.includes('mode != "assistant"') ||
    !firmwareApp.includes("UiActionType::FocusStart") ||
    !firmwareApp.includes("UiActionType::ReminderSnooze") ||
    !firmwareApp.includes("UiActionType::SceneRun") ||
    !firmwareApp.includes("UiActionType::MediaControl") ||
    !firmwareApp.includes("UiActionType::ClipboardCopy")
  ) {
    throw new Error("Tab5 v0.5 必须端到端接入桌面助理及更多页安全命令");
  }
  const ledcClockSourceIndex = firmwareApp.indexOf(
    "ledcSetClockSource(LEDC_USE_PLL_DIV_CLK);",
  );
  const m5BeginIndex = firmwareApp.indexOf("M5.begin(config);");
  if (
    ledcClockSourceIndex === -1 ||
    m5BeginIndex === -1 ||
    ledcClockSourceIndex > m5BeginIndex
  ) {
    throw new Error(
      "Tab5 必须在 M5Unified 使用 LEDC 前统一选择 80MHz PLL 时钟源",
    );
  }
  if (firmwareApp.includes("esp_task_wdt_add(nullptr)")) {
    throw new Error("Tab5 UI 主循环不能订阅会触发循环重启的任务看门狗");
  }
  if (!firmwareApp.includes('pet_id == "chibi-skadi"')) {
    throw new Error("Tab5 内置 Pet 不得重复请求外部素材包");
  }
  if (
    !firmwareApp.includes("kPetRequestSettlingMs = 500") ||
    !firmwareApp.includes("pet_request_not_before_ = millis() + kPetRequestSettlingMs") ||
    !firmwareApp.includes("if (now_ms < pet_request_not_before_) return;")
  ) {
    throw new Error("Tab5 必须在确认快照后延迟主题请求，避免 ACK 与资源请求争用 USB CDC");
  }
  if (
    deviceProtocol.includes(
      "wake_requested &&\n      connected &&\n      state_ != State::Ready",
    )
  ) {
    throw new Error("Tab5 收到 USB 唤醒时必须允许重置旧认证会话");
  }
  if (
    !deviceProtocol.includes(
      'strcmp(transport_->kind(), "usb") == 0) {\n    startHandshake(now_ms, true);',
    )
  ) {
    throw new Error("Tab5 USB 主机唤醒必须重置协议序号后重新握手");
  }
  if (
    !deviceProtocol.includes(
      'code == "RESYNC_REQUIRED" || code == "INVALID_SESSION") {\n      startHandshake(millis(), true);',
    )
  ) {
    throw new Error("Tab5 协议重同步必须重置双向序号，避免永久重连循环");
  }
  const protocolVersionMaterialUses = deviceProtocol.match(
    /String\(static_cast<unsigned int>\(kProtocolVersion\)\)/g,
  )?.length ?? 0;
  if (protocolVersionMaterialUses !== 3) {
    throw new Error(
      "Tab5 握手签名、加密密钥与附加认证数据必须统一使用当前协议版本常量",
    );
  }
  if (!deviceProtocol.includes('type != "ack" &&\n      type != "error"')) {
    throw new Error("Tab5 认证前不得对错误报文再次回复错误");
  }
  if (
    !usbTransport.includes("frame += '\\n'") ||
    !usbTransport.includes("Serial.write(") ||
    !usbTransport.includes("return written == frame.length()") ||
    usbTransport.includes("Serial.flush()")
  ) {
    throw new Error("Tab5 USB 协议帧必须单次写入且不得强制清空 CDC 待发队列");
  }
  if (
    !firmwareApp.includes("UsbTransport::prepareSerialBuffers();") ||
    firmwareApp.indexOf("UsbTransport::prepareSerialBuffers();") >
      firmwareApp.indexOf("M5.begin(config);")
  ) {
    throw new Error("Tab5 必须在 M5Unified 初始化串口前预配置 USB CDC 缓冲区");
  }
  const deviceCamera = await readFile(
    path.join(root, "firmware", "src", "device_camera.cpp"),
    "utf8",
  );
  if (
    !deviceCamera.includes("i2c_master_get_bus_handle(") ||
    deviceCamera.includes("i2cBusHandle(")
  ) {
    throw new Error(
      "Tab5 摄像头必须复用 M5Unified 已初始化的 ESP-IDF I2C 总线句柄",
    );
  }
  if (
    !deviceCamera.includes("camera_power.digitalWrite(6, false)") ||
    !deviceCamera.includes("camera_power.digitalWrite(6, true)") ||
    !deviceCamera.includes("delay(10)") ||
    !deviceCamera.includes("delay(100)")
  ) {
    throw new Error("Tab5 摄像头初始化前必须在主时钟稳定后复位并等待传感器");
  }
  if (
    !deviceCamera.includes("kCameraClockPin = GPIO_NUM_36") ||
    !deviceCamera.includes("kCameraClockHz = 24'000'000") ||
    !deviceCamera.includes("timer_config.timer_num = LEDC_TIMER_2") ||
    !deviceCamera.includes("channel_config.channel = LEDC_CHANNEL_6") ||
    !deviceCamera.includes("ledc_channel_config(&channel_config)") ||
    !deviceCamera.includes("ledc_get_freq(") ||
    !deviceCamera.includes("timer_config.clk_cfg = LEDC_USE_PLL_DIV_CLK") ||
    !deviceCamera.includes("frequency_delta > kCameraClockHz / 100U")
  ) {
    throw new Error(
      "Tab5 摄像头必须用独立 LEDC 资源为 GPIO36 提供 24MHz 主时钟",
    );
  }
  if (
    !deviceCamera.includes("camera_power.getWriteValue(6)") ||
    !deviceCamera.includes("kCameraSccbAddress = 0x36") ||
    !deviceCamera.includes("kCameraSensorId = 0xeb52") ||
    !deviceCamera.includes("i2c_master_probe(") ||
    !deviceCamera.includes("i2c_master_transmit_receive(") ||
    !deviceCamera.includes("verifyCameraSensor(i2c_handle, error)") ||
    !deviceCamera.includes("kCameraProbeAttempts = 10")
  ) {
    throw new Error(
      "Tab5 摄像头必须验证复位电平、0x36 控制地址与 SC202CS/SC2356 型号",
    );
  }
  if (
    !deviceCamera.includes("M5.In_I2C.release()") ||
    !deviceCamera.includes("camera_owns_i2c_ = true") ||
    !deviceCamera.includes("kCameraI2cPort = I2C_NUM_0") ||
    !deviceCamera.includes("kCameraSclPin = 32") ||
    !deviceCamera.includes("kCameraSdaPin = 31") ||
    !deviceCamera.includes("csi_config.begin(camera_config, true)") ||
    !deviceCamera.includes("M5.In_I2C.begin()")
  ) {
    throw new Error(
      "Tab5 拍照期间必须让 esp_video 独占内部 I2C，并在结束后恢复 M5Unified",
    );
  }
  if (
    deviceCamera.includes("previous_log_level_") ||
    deviceCamera.includes("camera_logs_suppressed_")
  ) {
    throw new Error(
      "Tab5 摄像头结束时不得恢复 ESP 日志，避免污染 USB JSON 协议",
    );
  }
  const captureMetadataIndex = deviceCamera.indexOf(
    "if (!makeCaptureId(capture_id_))",
  );
  const initializeCaptureIndex = deviceCamera.indexOf(
    "if (!initializeCamera(error))",
  );
  if (
    !deviceCamera.includes("capture_id_.reserve(16)") ||
    !deviceCamera.includes("sha256_.reserve(64)") ||
    !deviceCamera.includes("bool writeHexDigest(") ||
    captureMetadataIndex === -1 ||
    initializeCaptureIndex === -1 ||
    captureMetadataIndex > initializeCaptureIndex
  ) {
    throw new Error(
      "Tab5 必须在占用 JPEG 编码内存前预分配并生成照片元数据",
    );
  }
  if (
    !firmwareApp.includes("captureWithReleasedStorage(") ||
    !firmwareApp.includes("pet_store_.suspendForCamera(error)") ||
    !firmwareApp.includes("pet_store_.resumeAfterCamera(storage_error)") ||
    !firmwareApp.includes("ui_.suspendBundledStorageForCamera()") ||
    !firmwareApp.includes("ui_.resumeBundledStorageAfterCamera()") ||
    !firmwareApp.includes("delay(25)")
  ) {
    throw new Error(
      "Tab5 拍照时必须暂时释放 microSD 与 SPIFFS 的 VFS 槽位，并在结束后恢复主题存储",
    );
  }
  if (
    !firmwareApp.includes("esp_log_set_vprintf(discardEspLog)") ||
    !firmwareApp.includes('esp_log_level_set("*", ESP_LOG_NONE)')
  ) {
    throw new Error("Tab5 应在启动后永久关闭 ESP 日志，避免日志污染 USB JSON 协议");
  }
  if (
    !tab5Ui.includes("lgfx_tinfl_decompress(") ||
    !tab5Ui.includes("std::malloc(sizeof(lgfx_tinfl_decompressor))") ||
    tab5Ui.includes("lgfx_tinfl_decompress_mem_to_mem(")
  ) {
    throw new Error(
      "Tab5 内置主题解压器状态必须存放在堆上，避免 loopTask 栈溢出重启",
    );
  }
  const sources = (await readdir(coreDirectory))
    .filter((file) => file.endsWith(".cpp"))
    .sort()
    .map((file) => path.join(coreDirectory, file));
  const compiler = process.env.CXX || "c++";
  const compile = spawnSync(compiler, [
    "-std=c++17",
    "-Wall",
    "-Wextra",
    "-Wpedantic",
    "-Werror",
    "-I",
    coreDirectory,
    "-I", path.join(root, "firmware", "test_native", "fakes"),
    "-I", path.join(root, "firmware", "src"),
    path.join(root, "firmware", "src", "life_store.cpp"),
    path.join(root, "firmware", "src", "transports", "usb_transport.cpp"),
    ...sources,
    testSource,
    "-o",
    executable,
  ], { stdio: "inherit" });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) process.exit(compile.status ?? 1);

  const run = spawnSync(executable, [], { stdio: "inherit" });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exit(run.status ?? 1);

  const behavior = path.join(temporary, "life-behavior");
  const replay = spawnSync(compiler, [
    "-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", "-I", coreDirectory,
    ...sources.filter(file => path.basename(file).startsWith("life")),
    path.join(root, "firmware", "test_native", "life_behavior.cpp"), "-o", behavior,
  ], { stdio: "inherit" });
  if (replay.error) throw replay.error;
  if (replay.status !== 0) process.exit(replay.status ?? 1);
  const measurements = spawnSync(behavior, [], { stdio: "inherit" });
  if (measurements.error) throw measurements.error;
  process.exitCode = measurements.status ?? 1;
} finally {
  await rm(temporary, { recursive: true, force: true });
}
