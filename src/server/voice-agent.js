import { randomUUID } from "node:crypto";

const SAMPLE_RATE = 16_000;
const MAX_AUDIO_CHUNK_BYTES = 2_048;
const MAX_AUDIO_BYTES = SAMPLE_RATE * 2 * 60;
const DEFAULT_AUTO_LISTEN_SECONDS = 20;
const DEFAULT_CHAT_LISTENING_TIMEOUT_MS = 65_000;
const DEFAULT_CARE_LISTENING_TIMEOUT_MS = 65_000;
const LISTENING_TIMEOUT_ERROR = "设备语音会话超时，请再试一次";
const REMOTE_AUDIO_CHUNK_BYTES = 2_048;
const REMOTE_AUDIO_PREBUFFER_CHUNKS = 4;
const REMOTE_AUDIO_PACE_NUMERATOR = 7;
const REMOTE_AUDIO_PACE_DENOMINATOR = 8;
const REMOTE_AUDIO_SLOT_TIMEOUT_MS = 5_000;
const ASSISTANT_CONFIRMATION_TTL_MS = 10 * 60_000;
const MAX_ASSISTANT_CONFIRMATIONS = 64;

function voiceAbortError() {
  const error = new Error("语音回复已取消");
  error.name = "AbortError";
  return error;
}

function delay(milliseconds, signal) {
  if (signal?.aborted) return Promise.reject(voiceAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(voiceAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function* singlePcmStream(pcm) {
  yield pcm;
}

function validBase64(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= Math.ceil(MAX_AUDIO_CHUNK_BYTES / 3) * 4 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function usableTranscript(value) {
  const transcript = String(value ?? "").trim();
  if (!transcript) return "";
  const characters = [...transcript].filter((character) => !/\s/u.test(character));
  if (characters.length < 8) return transcript;
  const counts = new Map();
  for (const character of characters) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }
  const mostFrequent = Math.max(...counts.values());
  // Whisper may emit one repeated syllable for mostly-noise recordings. Do not
  // let that malformed transcript become a seemingly deliberate chat message.
  if (counts.size <= 3 && mostFrequent / characters.length >= 0.7) return "";
  return transcript;
}

function validListeningTimeout(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > 120_000) {
    throw new RangeError(`${name} must be an integer between 1 and 120000 milliseconds`);
  }
  return value;
}

export class VoiceAgent {
  #sessions = new Map();
  #assistantConfirmations = new Map();
  #nextRemoteAudioId = 1;

  constructor({
    store,
    petAgent,
    careAgent = null,
    settings = null,
    transcriber,
    speechSynthesizer = null,
    assistantIntentAgent = null,
    reminderScheduler = null,
    chatListeningTimeoutMs = DEFAULT_CHAT_LISTENING_TIMEOUT_MS,
    careListeningTimeoutMs = DEFAULT_CARE_LISTENING_TIMEOUT_MS,
  } = {}) {
    if (!store || !petAgent || !transcriber) {
      throw new TypeError("VoiceAgent requires store, petAgent, and transcriber");
    }
    if (typeof transcriber.available !== "function" || typeof transcriber.transcribe !== "function") {
      throw new TypeError("VoiceAgent transcriber must provide available and transcribe");
    }
    this.store = store;
    this.petAgent = petAgent;
    this.careAgent = careAgent;
    this.settings = settings;
    this.transcriber = transcriber;
    if (
      speechSynthesizer !== null &&
      (typeof speechSynthesizer.available !== "function" ||
       typeof speechSynthesizer.synthesize !== "function")
    ) {
      throw new TypeError("VoiceAgent speechSynthesizer must provide available and synthesize");
    }
    this.speechSynthesizer = speechSynthesizer;
    if ((assistantIntentAgent === null) !== (reminderScheduler === null)) {
      throw new TypeError("VoiceAgent assistant intent and reminder services must be configured together");
    }
    this.assistantIntentAgent = assistantIntentAgent;
    this.reminderScheduler = reminderScheduler;
    this.chatListeningTimeoutMs = validListeningTimeout(
      chatListeningTimeoutMs,
      "chatListeningTimeoutMs",
    );
    this.careListeningTimeoutMs = validListeningTimeout(
      careListeningTimeoutMs,
      "careListeningTimeoutMs",
    );
  }

  async start(session, { mode = "chat", home } = {}) {
    if (!session?.ready || typeof session.deviceId !== "string") {
      throw new Error("设备语音会话未认证");
    }
    if (!["usb", "wifi"].includes(session.transport?.kind)) {
      throw new Error("语音对话首版需要 USB 或 Wi-Fi 链路");
    }
    if (!["chat", "command", "care", "phone", "assistant"].includes(mode)) throw new Error("语音模式无效");
    if (mode === "care" && !this.careAgent) throw new Error("主动关怀语音服务不可用");
    if (mode === "assistant") {
      if (!this.assistantIntentAgent || !this.reminderScheduler?.available) {
        throw new Error("语音提醒服务不可用");
      }
      if (!await this.#assistantVoiceEnabled()) throw new Error("语音提醒当前已关闭");
    }
    if (!await this.transcriber.available()) throw new Error("本地中文转写模型未准备好");
    this.#cancel(this.#sessions.get(session.deviceId));

    const entry = {
      deviceId: session.deviceId,
      session,
      mode,
      home: mode === "phone" ? home : undefined,
      audioChunks: [],
      audioBytes: 0,
      stopping: false,
      cancelled: false,
      abortController: new AbortController(),
      listeningTimer: null,
    };
    this.#sessions.set(session.deviceId, entry);
    this.store.setVoice({
      status: "listening",
      mode,
      transcript: null,
      error: null,
      deviceId: session.deviceId,
    });
    if (mode === "care") this.store.setCare({ status: "listening", error: null });
    this.#armListeningTimeout(entry);
    if (mode === "phone" && typeof this.petAgent.warmChat === "function") {
      void this.petAgent.warmChat().catch(() => {});
    }
    return { accepted: true, mode };
  }

  acceptAudio(session, payload) {
    const entry = this.#sessions.get(session?.deviceId);
    if (!entry || entry.session !== session || entry.stopping || entry.cancelled) return false;
    if (
      payload?.event !== "voice.audio" ||
      payload.sampleRate !== SAMPLE_RATE ||
      payload.numChannels !== 1 ||
      !Number.isInteger(payload.samplesPerChannel) ||
      payload.samplesPerChannel < 1 ||
      payload.samplesPerChannel > MAX_AUDIO_CHUNK_BYTES / 2 ||
      !validBase64(payload.data)
    ) {
      throw new Error("语音音频块无效");
    }
    const audio = Buffer.from(payload.data, "base64");
    if (audio.byteLength !== payload.samplesPerChannel * 2) {
      throw new Error("语音音频块长度无效");
    }
    if (entry.audioBytes + audio.byteLength > MAX_AUDIO_BYTES) {
      this.#fail(entry, new Error("单次语音最长 60 秒"));
      return false;
    }
    entry.audioChunks.push(audio);
    entry.audioBytes += audio.byteLength;
    return true;
  }

  async stop(deviceId, { silent = false } = {}) {
    const entry = this.#sessions.get(deviceId);
    if (!entry) return { accepted: false };
    if (entry.stopping) return { accepted: true };
    entry.stopping = true;
    this.#clearListeningTimeout(entry);
    if (!silent) this.store.setVoice({ status: "transcribing" });
    void this.#finalize(entry).catch((error) => this.#fail(entry, error));
    return { accepted: true };
  }

  async close() {
    for (const entry of this.#sessions.values()) this.#cancel(entry);
    this.#sessions.clear();
    this.#assistantConfirmations.clear();
  }

  async cancel(deviceId) {
    const entry = this.#sessions.get(deviceId);
    if (!entry) return { accepted: false };
    this.#cancel(entry);
    this.store.setVoice({
      status: "idle",
      mode: null,
      transcript: null,
      error: null,
      deviceId: null,
    });
    if (entry.mode === "care") this.store.setCare({ status: "idle", error: null });
    if (entry.mode === "assistant") this.#assistantConfirmations.delete(deviceId);
    return { accepted: true };
  }

  async stopCareConversation() {
    const entries = [...this.#sessions.values()]
      .filter((entry) => entry.mode === "care");
    for (const entry of entries) this.#cancel(entry);
    if (entries.length) {
      this.store.setVoice({
        status: "idle",
        mode: null,
        transcript: null,
        error: null,
        deviceId: null,
      });
      this.store.setCare({ status: "idle", error: null });
    }
    return { stoppedSessions: entries.length };
  }

  async disconnect(session) {
    const entry = this.#sessions.get(session?.deviceId);
    if (!entry || entry.session !== session) return;
    this.#cancel(entry);
    this.store.setVoice({
      status: "idle",
      mode: null,
      transcript: null,
      error: null,
      deviceId: null,
    });
    if (entry.mode === "care") this.store.setCare({ status: "idle", error: null });
    if (entry.mode === "assistant") this.#assistantConfirmations.delete(entry.deviceId);
  }

  async #finalize(entry) {
    if (!this.#active(entry)) return;
    this.#clearListeningTimeout(entry);
    const audio = entry.audioBytes > 0
      ? Buffer.concat(entry.audioChunks, entry.audioBytes)
      : null;
    const transcript = audio
      ? usableTranscript(await this.transcriber.transcribe(audio, {
        signal: entry.abortController.signal,
      }))
      : "";
    if (!this.#active(entry)) return;
    const phoneMode = entry.mode === "phone";
    if (!phoneMode) this.#sessions.delete(entry.deviceId);
    if (!transcript) {
      if (entry.mode === "care") {
        this.store.setVoice({
          status: "completed",
          transcript: null,
          error: null,
        });
        entry.session.sendEvent({
          event: "care.reply",
          source: "voice",
          ok: true,
          text: "",
          continueListening: false,
          nextObservationMinutes: null,
          autoListenSeconds: await this.#autoListenSeconds(),
        });
        this.store.setCare({ status: "idle", error: null });
        return;
      }
      if (phoneMode) {
        const reply = "我刚才没听清，你再说一遍好吗？";
        this.store.setVoice({
          status: "completed",
          transcript: null,
          error: null,
        });
        try {
          await this.#sendPhoneReply(entry, reply);
        } catch (error) {
          if (error?.name === "AbortError" || !this.#active(entry)) return;
          if (!error?.remoteSpeechStarted) await this.#sendPhoneTextReply(entry, reply);
        }
        if (this.#active(entry)) this.#sessions.delete(entry.deviceId);
        return;
      }
      this.store.setVoice({
        status: "failed",
        transcript: null,
        error: "没有听清，请再说一次",
      });
      entry.session.sendEvent({
        event: "voice.reply",
        ok: false,
        text: "没有听清，请再说一次",
      });
      return;
    }
    this.store.setVoice({ status: "processing", transcript, error: null });
    if (entry.mode === "assistant") {
      await this.#handleAssistantIntent(entry, transcript);
      return;
    }
    if (entry.mode === "command") {
      const command = this.petAgent.queueCommand(transcript);
      this.store.setVoice({ status: "awaiting-confirmation" });
      entry.session.sendEvent({
        event: "voice.command.queued",
        requestId: command.requestId,
        text: transcript,
      });
      return;
    }
    if (entry.mode === "care") {
      const result = await this.careAgent.respondToText(transcript, {
        deviceId: entry.deviceId,
        state: { source: "voice" },
      });
      this.store.setVoice({ status: "completed" });
      entry.session.sendEvent({
        event: "care.reply",
        source: "voice",
        ok: true,
        text: this.#boundedDeviceText(result.say),
        continueListening: result.continueListening,
        nextObservationMinutes: result.nextObservationMinutes,
        autoListenSeconds: await this.#autoListenSeconds(),
        actionStatus: result.actionResult ?? null,
      });
      this.store.setCare({ status: "idle" });
      return;
    }
    const result = await this.petAgent.chat(transcript, entry.home);
    if (phoneMode && !this.#active(entry)) return;
    this.store.setVoice({ status: "completed" });
    const reply = this.#boundedDeviceText(result.reply);
    if (!phoneMode) {
      entry.session.sendEvent({
        event: "voice.reply",
        ok: true,
        text: reply,
      });
      return;
    }

    try {
      await this.#sendPhoneReply(entry, reply);
    } catch (error) {
      if (error?.name === "AbortError" || !this.#active(entry)) return;
      if (!error?.remoteSpeechStarted) await this.#sendPhoneTextReply(entry, reply);
    }
    if (this.#active(entry)) this.#sessions.delete(entry.deviceId);
  }

  #active(entry) {
    return this.#sessions.get(entry.deviceId) === entry && !entry.cancelled;
  }

  #cancel(entry) {
    if (!entry) return;
    this.#clearListeningTimeout(entry);
    entry.cancelled = true;
    entry.stopping = true;
    entry.abortController.abort();
    if (this.#sessions.get(entry.deviceId) === entry) {
      this.#sessions.delete(entry.deviceId);
    }
  }

  #fail(entry, error) {
    if (entry.cancelled) return;
    this.#clearListeningTimeout(entry);
    if (this.#sessions.get(entry.deviceId) === entry) {
      this.#sessions.delete(entry.deviceId);
    }
    this.store.setVoice({ status: "failed", error: error.message });
    try {
      if (entry.mode === "care") {
        this.store.setCare({ status: "failed", error: error.message });
        entry.session.sendEvent({
          event: "care.reply",
          source: "voice",
          ok: false,
          text: this.#boundedDeviceText(error.message),
          continueListening: false,
          nextObservationMinutes: null,
          autoListenSeconds: DEFAULT_AUTO_LISTEN_SECONDS,
        });
      } else {
        entry.session.sendEvent({
          event: "voice.reply",
          ok: false,
          text: this.#boundedDeviceText(error.message),
          ...(entry.mode === "phone" ? {
            continueListening: false,
            autoListenSeconds: DEFAULT_AUTO_LISTEN_SECONDS,
          } : {}),
        });
      }
    } catch {
      // The transport may already be closed.
    }
  }

  async #autoListenSeconds() {
    if (!this.settings?.load) return DEFAULT_AUTO_LISTEN_SECONDS;
    try {
      const value = (await this.settings.load())?.care?.autoListenSeconds;
      return Number.isInteger(value) && value >= 5 && value <= 60
        ? value
        : DEFAULT_AUTO_LISTEN_SECONDS;
    } catch {
      return DEFAULT_AUTO_LISTEN_SECONDS;
    }
  }

  async #assistantVoiceEnabled() {
    if (!this.settings?.load) return false;
    try {
      return (await this.settings.load())?.assistant?.voiceReminderEnabled === true;
    } catch {
      return false;
    }
  }

  async #handleAssistantIntent(entry, transcript) {
    const storedConfirmation = this.#assistantConfirmations.get(entry.deviceId) ?? null;
    const pending = storedConfirmation?.expiresAt >= Date.now()
      ? { text: storedConfirmation.text, question: storedConfirmation.question }
      : null;
    if (storedConfirmation && !pending) this.#assistantConfirmations.delete(entry.deviceId);
    const intent = await this.assistantIntentAgent.interpret(transcript, { pending });
    if (intent.status === "needs-confirmation") {
      const confirmation = { text: intent.text, question: intent.question };
      this.#assistantConfirmations.delete(entry.deviceId);
      this.#assistantConfirmations.set(entry.deviceId, {
        ...confirmation,
        expiresAt: Date.now() + ASSISTANT_CONFIRMATION_TTL_MS,
      });
      while (this.#assistantConfirmations.size > MAX_ASSISTANT_CONFIRMATIONS) {
        this.#assistantConfirmations.delete(this.#assistantConfirmations.keys().next().value);
      }
      this.store.setVoice({ status: "awaiting-confirmation", error: null });
      entry.session.sendEvent({
        event: "assistant.intent.confirmation",
        text: confirmation.text,
        question: confirmation.question,
      });
      return;
    }

    this.#assistantConfirmations.delete(entry.deviceId);
    if (intent.status === "ready") {
      const result = await this.reminderScheduler.create(intent.text, intent.dueAt, {
        commandId: randomUUID(),
      });
      this.store.setVoice({ status: "completed", error: null });
      entry.session.sendEvent({
        event: "assistant.reminder.created",
        reminderId: result.reminder.id,
        text: result.reminder.text,
        dueAt: result.reminder.dueAt,
      });
      return;
    }

    const message = intent.message ?? "这句话不能创建提醒";
    this.store.setVoice({ status: "completed", error: null });
    entry.session.sendEvent({
      event: "assistant.intent.result",
      ok: intent.status === "cancelled",
      text: this.#boundedDeviceText(message),
    });
  }

  #nextAudioId() {
    const audioId = this.#nextRemoteAudioId;
    this.#nextRemoteAudioId = audioId >= 0xffff_ffff ? 1 : audioId + 1;
    return audioId;
  }

  async #sendPhoneTextReply(entry, reply) {
    if (!this.#active(entry)) return;
    entry.session.sendEvent({
      event: "voice.reply",
      ok: true,
      text: reply,
      continueListening: true,
      autoListenSeconds: await this.#autoListenSeconds(),
    });
  }

  async #sendPhoneReply(entry, reply) {
    const canUseLocalVoice = this.speechSynthesizer &&
      await this.speechSynthesizer.available();
    if (!this.#active(entry)) return;
    if (!canUseLocalVoice) {
      await this.#sendPhoneTextReply(entry, reply);
      return;
    }
    if (typeof this.speechSynthesizer.synthesizeStream === "function") {
      const stream = await this.speechSynthesizer.synthesizeStream(reply, {
        signal: entry.abortController.signal,
      });
      if (!this.#active(entry)) return;
      await this.#sendPhoneSpeechStream(entry, reply, stream);
      return;
    }
    const pcm = await this.speechSynthesizer.synthesize(reply, {
      signal: entry.abortController.signal,
    });
    if (!this.#active(entry)) return;
    await this.#sendPhoneSpeech(entry, reply, pcm);
  }

  async #waitForReliableSlot(entry) {
    const startedAt = Date.now();
    while (this.#active(entry)) {
      const pending = entry.session.pendingAcknowledgements;
      const hasPending = Number.isInteger(pending) && pending > 0;
      if (!hasPending) return;
      if (Date.now() - startedAt >= REMOTE_AUDIO_SLOT_TIMEOUT_MS) {
        throw new Error("设备语音链路确认超时");
      }
      await delay(5, entry.abortController.signal);
    }
    throw voiceAbortError();
  }

  async #sendReliablePhoneEvent(entry, event) {
    if (typeof entry.session.sendEventTracked === "function") {
      await entry.session.sendEventTracked(event);
      return;
    }
    await this.#waitForReliableSlot(entry);
    if (!this.#active(entry)) throw voiceAbortError();
    entry.session.sendEvent(event);
  }

  async #sendPhoneSpeech(entry, reply, pcm) {
    if (!Buffer.isBuffer(pcm) || pcm.byteLength === 0 || pcm.byteLength % 2 !== 0) {
      throw new Error("本机女声输出格式无效");
    }
    await this.#sendPhoneSpeechChunks(entry, reply, singlePcmStream(pcm));
  }

  async #sendPhoneSpeechStream(entry, reply, stream) {
    await this.#sendPhoneSpeechChunks(entry, reply, stream);
  }

  async #sendPhoneSpeechChunks(entry, reply, stream) {
    const iterator = stream?.[Symbol.asyncIterator]?.();
    if (!iterator || typeof iterator.next !== "function") {
      throw new TypeError("本机女声音频流无效");
    }
    const first = await iterator.next();
    if (first.done || !Buffer.isBuffer(first.value) || first.value.byteLength === 0) {
      throw new Error("本机女声音频流为空");
    }
    const audioId = this.#nextAudioId();
    const autoListenSeconds = await this.#autoListenSeconds();
    let remoteSpeechStarted = false;
    let remoteSpeechFinished = false;
    let pending = Buffer.alloc(0);
    let sentChunks = 0;
    const sendPcm = async (value) => {
      if (!Buffer.isBuffer(value) || value.byteLength === 0) return;
      pending = pending.byteLength ? Buffer.concat([pending, value]) : Buffer.from(value);
      const completeBytes = pending.byteLength - (pending.byteLength % 2);
      let offset = 0;
      while (offset + REMOTE_AUDIO_CHUNK_BYTES <= completeBytes) {
        const chunk = pending.subarray(offset, offset + REMOTE_AUDIO_CHUNK_BYTES);
        await this.#sendPhoneAudioChunk(entry, audioId, chunk, sentChunks);
        sentChunks += 1;
        offset += REMOTE_AUDIO_CHUNK_BYTES;
      }
      pending = Buffer.from(pending.subarray(offset));
    };
    try {
      await this.#sendReliablePhoneEvent(entry, {
        event: "voice.reply",
        ok: true,
        text: reply,
        remoteAudio: true,
        audioId,
        continueListening: true,
        autoListenSeconds,
      });
      remoteSpeechStarted = true;
      await sendPcm(first.value);
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        await sendPcm(next.value);
      }
      if (pending.byteLength % 2 !== 0) throw new Error("本机女声音频流采样不完整");
      if (pending.byteLength > 0) {
        await this.#sendPhoneAudioChunk(entry, audioId, pending, sentChunks);
        sentChunks += 1;
      }
      if (sentChunks === 0) throw new Error("本机女声音频流为空");
      await this.#sendReliablePhoneEvent(entry, {
        event: "voice.audio.end",
        audioId,
      });
      remoteSpeechFinished = true;
    } catch (error) {
      if (remoteSpeechStarted && !remoteSpeechFinished && this.#active(entry)) {
        await this.#sendReliablePhoneEvent(entry, {
          event: "voice.audio.end",
          audioId,
        }).catch(() => {});
      }
      if (remoteSpeechStarted && error && typeof error === "object") {
        error.remoteSpeechStarted = true;
      }
      throw error;
    } finally {
      await iterator.return?.().catch(() => {});
    }
  }

  async #sendPhoneAudioChunk(entry, audioId, chunk, sentChunks) {
    if (!Buffer.isBuffer(chunk) || chunk.byteLength === 0 || chunk.byteLength % 2 !== 0) {
      throw new Error("本机女声音频分块无效");
    }
    await this.#sendReliablePhoneEvent(entry, {
      event: "voice.audio.chunk",
      audioId,
      sampleRate: SAMPLE_RATE,
      samplesPerChannel: chunk.byteLength / 2,
      data: chunk.toString("base64"),
    });
    if (sentChunks + 1 >= REMOTE_AUDIO_PREBUFFER_CHUNKS &&
        chunk.byteLength === REMOTE_AUDIO_CHUNK_BYTES) {
      const durationMs = (chunk.byteLength / 2 / SAMPLE_RATE) * 1_000;
      await delay(
        Math.round(durationMs * REMOTE_AUDIO_PACE_NUMERATOR / REMOTE_AUDIO_PACE_DENOMINATOR),
        entry.abortController.signal,
      );
    }
  }

  #armListeningTimeout(entry) {
    entry.listeningTimer = setTimeout(() => {
      if (!this.#active(entry) || entry.stopping) return;
      this.#fail(entry, new Error(LISTENING_TIMEOUT_ERROR));
    }, entry.mode === "care"
      ? this.careListeningTimeoutMs
      : this.chatListeningTimeoutMs);
    entry.listeningTimer.unref?.();
  }

  #clearListeningTimeout(entry) {
    if (entry?.listeningTimer === null || entry?.listeningTimer === undefined) return;
    clearTimeout(entry.listeningTimer);
    entry.listeningTimer = null;
  }

  #boundedDeviceText(value, maximumBytes = 240) {
    const source = Buffer.from(String(value ?? ""), "utf8");
    if (source.length <= maximumBytes) return source.toString("utf8");
    let end = maximumBytes;
    while (end > 0 && (source[end] & 0xc0) === 0x80) end -= 1;
    return source.subarray(0, end).toString("utf8");
  }
}
