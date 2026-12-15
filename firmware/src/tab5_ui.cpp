#include "tab5_ui.hpp"

#if __has_include("../../assets/gemin-local/idle/frames.hpp")
#include "../../assets/gemin-local/idle/frames.hpp"
#define CODEX_HAS_IDLE_PREVIEW 1
#endif

#include <esp_heap_caps.h>
#include <SPIFFS.h>
#include <lgfx/utility/lgfx_miniz.h>
#include <mbedtls/sha256.h>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <new>

namespace codex::firmware {
namespace {

constexpr Rect kThemeChoice{16, 88, 186, 72};
constexpr Rect kGeminChoice{218, 88, 186, 72};
#if defined(CODEX_HAS_IDLE_PREVIEW)
constexpr Rect kIdleArt{18, 180, 384, 416};
constexpr std::uint16_t kIdlePaper = 0xe77e;  // RGB565 of #e7edf7

std::uint8_t idlePose(const std::uint64_t now_ms) {
  const auto pos = now_ms % gemin_idle::cycle_ms;
  for (const auto& step : gemin_idle::steps) if (pos < step.end) return step.frame;
  return 0;
}
#endif

constexpr std::uint16_t kBackground = 0x0861;
constexpr std::uint16_t kPanel = 0x10e3;
constexpr std::uint16_t kPanelLight = 0x2145;
constexpr std::uint16_t kText = 0xef7d;
constexpr std::uint16_t kMuted = 0x8c71;
constexpr std::uint16_t kGreen = 0x4ee9;
constexpr std::uint16_t kOrange = 0xfd43;
constexpr std::uint16_t kRed = 0xf9e7;
constexpr std::uint16_t kBlue = 0x4d7f;
constexpr std::int16_t kKeyX = 330;
constexpr std::int16_t kKeyY = 204;
constexpr std::int16_t kKeyWidth = 208;
constexpr std::int16_t kKeyHeight = 88;
constexpr std::int16_t kTaskRowHeight = 72;
constexpr std::uint8_t kVisibleTaskRows = 5;
constexpr std::int16_t kRegionChunkRows = 64;
constexpr std::int16_t kRegionBufferWidth = 808;
constexpr const char* kQuotePauseMarks[] = {"，", "；", "。", "！", "？"};
constexpr std::uint64_t kTaskScrollFrameIntervalMs = 33;
constexpr std::uint64_t kRemotePointerTimeoutMs = 750;
constexpr std::uint64_t kRemotePointerRenderIntervalMs = 16;
constexpr std::uint64_t kClipboardScrollFrameIntervalMs = 33;
constexpr std::uint16_t kBundledPetWidth = 192;
constexpr std::uint16_t kBundledPetHeight = 208;
constexpr std::uint8_t kDefaultSpeakerVolume = 102;
constexpr std::size_t kBundledPetPixels =
    static_cast<std::size_t>(kBundledPetWidth) * kBundledPetHeight;

bool lowercaseHex(const String& value, const std::size_t length) {
  if (value.length() != length) return false;
  for (std::size_t index = 0; index < value.length(); ++index) {
    const auto character = value[index];
    if (!isDigit(character) && (character < 'a' || character > 'f')) return false;
  }
  return true;
}

String sha256Hex(const std::uint8_t* data, const std::size_t length) {
  if (data == nullptr || length == 0) return {};
  std::array<std::uint8_t, 32> digest{};
  if (mbedtls_sha256(data, length, digest.data(), 0) != 0) return {};
  static constexpr char kHex[] = "0123456789abcdef";
  String result;
  if (!result.reserve(64)) return {};
  for (const auto byte : digest) {
    result += kHex[byte >> 4U];
    result += kHex[byte & 0x0fU];
  }
  return result;
}

std::uint16_t bundledPetColor(
    const std::uint8_t* pixels,
    const std::size_t index) {
  const auto offset = index * 2U;
  return static_cast<std::uint16_t>(pixels[offset]) |
      (static_cast<std::uint16_t>(pixels[offset + 1]) << 8U);
}

std::uint16_t blendBundledPetColors(
    const std::uint16_t first,
    const std::uint16_t second,
    const std::uint16_t third = kPetTransparentColor,
    const std::uint16_t fourth = kPetTransparentColor,
    const std::uint8_t sample_count = 2) {
  const std::uint16_t samples[]{first, second, third, fourth};
  std::uint32_t red = 0;
  std::uint32_t green = 0;
  std::uint32_t blue = 0;
  std::uint8_t opaque = 0;
  for (std::uint8_t index = 0; index < sample_count; ++index) {
    const auto color = samples[index];
    if (color == kPetTransparentColor) continue;
    red += (color >> 11U) & 0x1fU;
    green += (color >> 5U) & 0x3fU;
    blue += color & 0x1fU;
    ++opaque;
  }
  if (opaque == 0 || opaque * 2U < sample_count) {
    return kPetTransparentColor;
  }
  return static_cast<std::uint16_t>(
      (((red + opaque / 2U) / opaque) << 11U) |
      (((green + opaque / 2U) / opaque) << 5U) |
      ((blue + opaque / 2U) / opaque));
}

std::uint16_t themeBackground(const DeskTheme theme) {
  switch (theme) {
    case DeskTheme::TidalSanctuary: return 0x0042;
    case DeskTheme::CrimsonTheater: return 0x1000;
    case DeskTheme::AbyssalHunt: return 0x0022;
    case DeskTheme::Standby: return 0x0000;
  }
  return 0x0000;
}

std::uint16_t themePanel(const DeskTheme theme) {
  switch (theme) {
    case DeskTheme::TidalSanctuary: return 0x0948;
    case DeskTheme::CrimsonTheater: return 0x2882;
    case DeskTheme::AbyssalHunt: return 0x0863;
    case DeskTheme::Standby: return 0x0841;
  }
  return kPanel;
}

std::uint16_t themePanelLight(const DeskTheme theme) {
  switch (theme) {
    case DeskTheme::TidalSanctuary: return 0x11cb;
    case DeskTheme::CrimsonTheater: return 0x4103;
    case DeskTheme::AbyssalHunt: return 0x18c5;
    case DeskTheme::Standby: return 0x1082;
  }
  return kPanelLight;
}

std::uint16_t themeBorder(const DeskTheme theme) {
  switch (theme) {
    case DeskTheme::TidalSanctuary:
    case DeskTheme::CrimsonTheater: return 0xcdb1;
    case DeskTheme::AbyssalHunt: return 0x94b2;
    case DeskTheme::Standby: return 0x632c;
  }
  return kMuted;
}

std::uint16_t themeAccent(const DeskTheme theme) {
  switch (theme) {
    case DeskTheme::TidalSanctuary: return 0x4dff;
    case DeskTheme::CrimsonTheater: return 0xfb09;
    case DeskTheme::AbyssalHunt: return 0x05df;
    case DeskTheme::Standby: return 0x7bef;
  }
  return kBlue;
}

const char* themeAssetPath(const DeskTheme theme, const bool celebrating) {
  switch (theme) {
    case DeskTheme::TidalSanctuary:
      return celebrating
          ? "/themes/tidal-smile.jpg"
          : "/themes/tidal-sanctuary.jpg";
    case DeskTheme::CrimsonTheater: return "/themes/crimson-theater.jpg";
    case DeskTheme::AbyssalHunt: return "/themes/abyssal-hunt.jpg";
    case DeskTheme::Standby: return nullptr;
  }
  return nullptr;
}

const char* stateLabel(const PresentationState state) {
  switch (state) {
    case PresentationState::Running: return "运行中";
    case PresentationState::NeedsInput: return "等待确认";
    case PresentationState::Reviewing: return "审查中";
    case PresentationState::Completed: return "已完成";
    case PresentationState::Blocked: return "遇到问题";
    case PresentationState::Ready: return "准备就绪";
  }
  return "准备就绪";
}

std::uint16_t stateColor(const PresentationState state) {
  switch (state) {
    case PresentationState::Completed: return kGreen;
    case PresentationState::NeedsInput:
    case PresentationState::Reviewing: return kOrange;
    case PresentationState::Blocked: return kRed;
    case PresentationState::Running: return kBlue;
    case PresentationState::Ready: return kMuted;
  }
  return kMuted;
}

std::size_t utf8CharacterLength(const char value) {
  const auto byte = static_cast<std::uint8_t>(value);
  if ((byte & 0x80U) == 0U) return 1;
  if ((byte & 0xe0U) == 0xc0U) return 2;
  if ((byte & 0xf0U) == 0xe0U) return 3;
  if ((byte & 0xf8U) == 0xf0U) return 4;
  return 1;
}

String compactNumber(const std::uint64_t value) {
  char text[24]{};
  if (value >= 1'000'000'000ULL) {
    snprintf(text, sizeof(text), "%.2fB", static_cast<double>(value) / 1'000'000'000.0);
  } else if (value >= 1'000'000ULL) {
    snprintf(text, sizeof(text), "%.2fM", static_cast<double>(value) / 1'000'000.0);
  } else if (value >= 1'000ULL) {
    snprintf(text, sizeof(text), "%.1fK", static_cast<double>(value) / 1'000.0);
  } else {
    snprintf(text, sizeof(text), "%llu", static_cast<unsigned long long>(value));
  }
  return String(text);
}

String compactBytes(const std::uint64_t value) {
  char text[24]{};
  constexpr double kGib = 1024.0 * 1024.0 * 1024.0;
  constexpr double kMib = 1024.0 * 1024.0;
  if (value >= static_cast<std::uint64_t>(kGib)) {
    snprintf(text, sizeof(text), "%.1f GB", static_cast<double>(value) / kGib);
  } else if (value >= static_cast<std::uint64_t>(kMib)) {
    snprintf(text, sizeof(text), "%.0f MB", static_cast<double>(value) / kMib);
  } else {
    snprintf(text, sizeof(text), "%.0f KB", static_cast<double>(value) / 1024.0);
  }
  return String(text);
}

String formatMediaTime(const std::uint64_t milliseconds) {
  const auto seconds = milliseconds / 1'000ULL;
  char text[16]{};
  snprintf(
      text,
      sizeof(text),
      "%llu:%02llu",
      static_cast<unsigned long long>(seconds / 60ULL),
      static_cast<unsigned long long>(seconds % 60ULL));
  return String(text);
}

const char* shortStateLabel(const PresentationState state) {
  switch (state) {
    case PresentationState::Running: return "运行";
    case PresentationState::NeedsInput: return "待确认";
    case PresentationState::Reviewing: return "审查";
    case PresentationState::Completed: return "完成";
    case PresentationState::Blocked: return "阻塞";
    case PresentationState::Ready: return "最近";
  }
  return "最近";
}

void hashBytes(
    std::uint64_t& hash,
    const void* data,
    const std::size_t length) {
  const auto* bytes = static_cast<const std::uint8_t*>(data);
  for (std::size_t index = 0; index < length; ++index) {
    hash ^= bytes[index];
    hash *= 1099511628211ULL;
  }
}

template <typename T>
void hashValue(std::uint64_t& hash, const T& value) {
  hashBytes(hash, &value, sizeof(value));
}

void hashString(std::uint64_t& hash, const std::string& value) {
  hashBytes(hash, value.data(), value.size());
  constexpr std::uint8_t separator = 0xff;
  hashValue(hash, separator);
}

void hashString(std::uint64_t& hash, const String& value) {
  hashBytes(hash, value.c_str(), value.length());
  constexpr std::uint8_t separator = 0xfe;
  hashValue(hash, separator);
}

std::uint64_t renderFingerprint(
    const Snapshot& snapshot,
    const String& connection_detail,
    const std::uint8_t transfer_progress,
    const bool voice_recording,
    const String& voice_mode,
    const bool phone_call_active,
    const bool camera_busy,
    const UiPage page,
    const std::int16_t clipboard_scroll_pixels,
    const std::uint64_t minute_bucket) {
  std::uint64_t hash = 1469598103934665603ULL;
  hashValue(hash, snapshot.bridge_connected);
  hashValue(hash, snapshot.state);
  hashValue(hash, snapshot.animation);
  hashString(hash, snapshot.selected_pet_id);
  hashValue(hash, snapshot.approval.present);
  hashValue(hash, snapshot.approval.safe_to_approve);
  hashString(hash, snapshot.approval.request_id);
  hashString(hash, snapshot.approval.title);
  hashString(hash, snapshot.approval.detail);
  hashString(hash, snapshot.approval.reason);
  hashString(hash, snapshot.companion.status);
  hashString(hash, snapshot.companion.mode);
  hashString(hash, snapshot.companion.request_id);
  hashString(hash, snapshot.companion.prompt);
  hashString(hash, snapshot.companion.reply);
  hashString(hash, snapshot.companion.error);
  hashString(hash, voice_mode);
  hashValue(hash, snapshot.telemetry.battery_percent);
  hashValue(hash, snapshot.telemetry.charging);
  hashValue(hash, snapshot.telemetry.wifi_rssi);
  hashValue(hash, snapshot.telemetry.transport);
  hashValue(hash, snapshot.assistant.event_speech_enabled);
  hashValue(hash, snapshot.assistant.voice_reminder_enabled);
  hashString(hash, snapshot.assistant.focus.status);
  hashString(hash, snapshot.assistant.focus.preset_id);
  hashValue(hash, snapshot.assistant.focus.focus_minutes);
  hashValue(hash, snapshot.assistant.focus.rest_minutes);
  hashValue(hash, snapshot.assistant.focus.started_at);
  hashValue(hash, snapshot.assistant.focus.ends_at);
  hashValue(hash, snapshot.assistant.focus.remaining_ms);
  hashString(hash, snapshot.assistant.focus.paused_phase);
  hashValue(hash, snapshot.assistant.focus.completed_rounds);
  hashValue(hash, snapshot.assistant.focus.minutes_today);
  hashValue(hash, snapshot.assistant.focus.rounds_today);
  hashValue(hash, snapshot.assistant.pending_reminder_count);
  hashValue(hash, snapshot.assistant.next_reminder.present);
  hashString(hash, snapshot.assistant.next_reminder.id);
  hashString(hash, snapshot.assistant.next_reminder.text);
  hashValue(hash, snapshot.assistant.next_reminder.due_at);
  hashValue(hash, snapshot.assistant.calendar.enabled);
  hashString(hash, snapshot.assistant.calendar.status);
  hashValue(hash, snapshot.assistant.calendar.next_event.present);
  hashString(hash, snapshot.assistant.calendar.next_event.id);
  hashString(hash, snapshot.assistant.calendar.next_event.title);
  hashValue(hash, snapshot.assistant.calendar.next_event.starts_at);
  hashValue(hash, snapshot.assistant.calendar.next_event.ends_at);
  hashValue(hash, snapshot.assistant.calendar.all_day_count);
  hashString(hash, snapshot.assistant.calendar.error);
  hashValue(hash, snapshot.assistant.weather.enabled);
  hashString(hash, snapshot.assistant.weather.status);
  hashString(hash, snapshot.assistant.weather.location_label);
  hashValue(hash, snapshot.assistant.weather.temperature_c);
  hashValue(hash, snapshot.assistant.weather.weather_code);
  hashString(hash, snapshot.assistant.weather.condition);
  hashValue(hash, snapshot.assistant.weather.minimum_c);
  hashValue(hash, snapshot.assistant.weather.maximum_c);
  hashValue(hash, snapshot.assistant.weather.precipitation_available);
  hashValue(hash, snapshot.assistant.weather.precipitation_probability);
  hashString(hash, snapshot.assistant.weather.air_quality);
  hashValue(hash, snapshot.assistant.weather.updated_at);
  hashString(hash, snapshot.assistant.weather.error);
  for (const auto& hour : snapshot.assistant.weather.hourly) {
    hashString(hash, hour.time);
    hashValue(hash, hour.temperature_c);
    hashValue(hash, hour.weather_code);
  }
  hashValue(hash, snapshot.assistant.quote.enabled);
  hashString(hash, snapshot.assistant.quote.status);
  hashString(hash, snapshot.assistant.quote.text);
  hashString(hash, snapshot.assistant.quote.attribution);
  hashString(hash, snapshot.assistant.quote.tone);
  hashValue(hash, snapshot.assistant.quote.updated_at);
  hashString(hash, snapshot.assistant.quote.error);
  hashValue(hash, snapshot.assistant.event.present);
  hashString(hash, snapshot.assistant.event.id);
  hashString(hash, snapshot.assistant.event.type);
  hashString(hash, snapshot.assistant.event.subject_id);
  hashString(hash, snapshot.assistant.event.title);
  hashString(hash, snapshot.assistant.event.detail);
  hashValue(hash, snapshot.assistant.event.occurred_at);
  for (const auto& action : snapshot.assistant.event.actions) {
    hashString(hash, action);
  }
  for (const auto& preset : snapshot.assistant.focus_presets) {
    hashString(hash, preset.id);
    hashString(hash, preset.label);
    hashValue(hash, preset.focus_minutes);
    hashValue(hash, preset.rest_minutes);
  }
  for (const auto& scene : snapshot.assistant.scenes) {
    hashString(hash, scene.id);
    hashString(hash, scene.label);
    hashString(hash, scene.icon);
  }
  hashValue(hash, snapshot.capabilities.voice);
  hashValue(hash, snapshot.capabilities.vision);
  hashValue(hash, snapshot.capabilities.sound);
  hashValue(hash, snapshot.capabilities.desk_assistant);
  for (const auto& pet : snapshot.pets) {
    hashString(hash, pet.id);
    hashString(hash, pet.display_name);
    hashValue(hash, pet.sprite_version);
    hashValue(hash, pet.builtin);
  }
  hashString(hash, connection_detail);
  hashValue(hash, transfer_progress);
  hashValue(hash, voice_recording);
  hashValue(hash, phone_call_active);
  hashValue(hash, camera_busy);
  hashValue(hash, page);
  if (page == UiPage::WorkStatus) {
    hashValue(hash, snapshot.state);
    hashValue(hash, snapshot.tokens.total);
    hashValue(hash, snapshot.account_tokens.lifetime);
    hashValue(hash, snapshot.account_tokens.today);
    hashValue(hash, snapshot.account_tokens.today_available);
    hashValue(hash, snapshot.quota.available);
    hashValue(hash, snapshot.quota.used_percent);
    hashValue(hash, snapshot.quota.resets_at);
    hashValue(hash, snapshot.quota.window_minutes);
    hashString(hash, snapshot.quota.name);
  }
  if (page == UiPage::More || page == UiPage::Music) {
    hashString(hash, snapshot.assistant.media.status);
    hashString(hash, snapshot.assistant.media.title);
    if (page == UiPage::Music) {
      hashString(hash, snapshot.assistant.media.artist);
      hashString(hash, snapshot.assistant.media.album);
      hashValue(hash, snapshot.assistant.media.duration_ms);
      hashValue(hash, snapshot.assistant.media.position_ms / 5'000);
      hashValue(hash, snapshot.assistant.media.playback_rate);
      hashString(hash, snapshot.assistant.media.lyrics_status);
      hashString(hash, snapshot.assistant.media.error);
      for (const auto& line : snapshot.assistant.media.lyric_lines) {
        hashValue(hash, line.start_ms);
        hashString(hash, line.text);
        hashValue(hash, line.active);
      }
    }
  }
  if (page == UiPage::More || page == UiPage::Clipboard) {
    hashString(hash, snapshot.assistant.clipboard.status);
    hashString(hash, snapshot.assistant.clipboard.source);
    hashValue(hash, snapshot.assistant.clipboard.sensitive_hidden);
    hashValue(hash, snapshot.assistant.clipboard.items.size());
    if (page == UiPage::Clipboard) {
      hashValue(hash, clipboard_scroll_pixels);
      hashString(hash, snapshot.assistant.clipboard.error);
      for (const auto& item : snapshot.assistant.clipboard.items) {
        hashString(hash, item.id);
        hashString(hash, item.preview);
        hashString(hash, item.kind);
        hashValue(hash, item.captured_at);
      }
    }
  }
  if (page == UiPage::More || page == UiPage::MacStatus) {
    const auto& status = snapshot.assistant.mac_status;
    hashString(hash, status.status);
    hashValue(hash, status.cpu_percent);
    hashValue(hash, status.memory_percent);
    if (page == UiPage::MacStatus) {
      hashValue(hash, status.memory_used_bytes);
      hashValue(hash, status.memory_total_bytes);
      hashValue(hash, status.disk_percent);
      hashValue(hash, status.disk_free_bytes);
      hashValue(hash, status.battery_percent);
      hashValue(hash, status.charging_available);
      hashValue(hash, status.charging);
      hashString(hash, status.ip_address);
      hashValue(hash, status.uptime_seconds);
      hashString(hash, status.error);
    }
  }
  if (page == UiPage::More || page == UiPage::Notifications) {
    hashValue(hash, snapshot.assistant.notifications.size());
    if (page == UiPage::Notifications) {
      for (const auto& notification : snapshot.assistant.notifications) {
        hashString(hash, notification.id);
        hashString(hash, notification.type);
        hashString(hash, notification.title);
        hashString(hash, notification.detail);
        hashValue(hash, notification.occurred_at);
      }
    }
  }
  hashValue(hash, minute_bucket);
  return hash;
}

String formatQuoteForDisplay(const std::string& text) {
  String formatted(text.c_str());
  for (const auto* mark : kQuotePauseMarks) {
    const auto position = formatted.indexOf(mark);
    if (position < 0) continue;
    const auto break_at = static_cast<unsigned int>(position + std::strlen(mark));
    if (break_at >= formatted.length()) continue;
    return formatted.substring(0, break_at) + "\n" + formatted.substring(break_at);
  }
  return formatted;
}

}  // namespace

bool Tab5Ui::begin(
    PetStore& pet_store,
    const String& device_id,
    const String& setup_code) {
  pet_store_ = &pet_store;
  device_id_ = device_id;
  setup_code_ = setup_code;
  canvas_.setPsram(true);
  canvas_.setColorDepth(16);
  if (canvas_.createSprite(kScreenWidth, kScreenHeight) == nullptr) return false;
  canvas_.setFont(&fonts::efontCN_16);
  frame_pixels_ = static_cast<std::uint16_t*>(heap_caps_malloc(
      kPetFrameBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (frame_pixels_ == nullptr) {
    frame_pixels_ = static_cast<std::uint16_t*>(malloc(kPetFrameBytes));
  }
  const auto region_bytes =
      static_cast<std::size_t>(kRegionBufferWidth) *
      kRegionChunkRows *
      sizeof(std::uint16_t);
  region_pixels_ = static_cast<std::uint16_t*>(heap_caps_malloc(
      region_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (region_pixels_ == nullptr) {
    region_pixels_ = static_cast<std::uint16_t*>(malloc(region_bytes));
  }
  const auto theme_scene_bytes =
      static_cast<std::size_t>(kThemeSceneArea.width) *
      kThemeSceneArea.height * sizeof(std::uint16_t);
  theme_scene_pixels_ = static_cast<std::uint16_t*>(heap_caps_malloc(
      theme_scene_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (theme_scene_pixels_ == nullptr) {
    theme_scene_pixels_ = static_cast<std::uint16_t*>(malloc(theme_scene_bytes));
  }
  M5.Display.setBrightness(128);
  M5.Speaker.setVolume(kDefaultSpeakerVolume);
  bundled_pet_ready_ = SPIFFS.begin(false);
  // The resident owns two copies of the journal plus a pixel work area.
  // Keep all three in PSRAM for the lifetime of the display.
  if (void* storage = heap_caps_malloc(sizeof(LifeRoom), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)) {
    auto* room = new (storage) LifeRoom();
    if (room->begin(pet_store.available())) {
      room_ = room;
      room_visible_ = true;
      idle_preview_visible_ = false;
    } else {
      room->~LifeRoom();
      heap_caps_free(storage);
    }
  }
  return frame_pixels_ != nullptr && region_pixels_ != nullptr &&
      theme_scene_pixels_ != nullptr;
}

void Tab5Ui::suspendBundledStorageForCamera() {
  if (!bundled_pet_ready_ || bundled_storage_suspended_for_camera_) return;
  SPIFFS.end();
  bundled_pet_ready_ = false;
  bundled_storage_suspended_for_camera_ = true;
}

bool Tab5Ui::resumeBundledStorageAfterCamera() {
  if (!bundled_storage_suspended_for_camera_) return true;
  bundled_pet_ready_ = SPIFFS.begin(false);
  if (!bundled_pet_ready_) return false;
  bundled_storage_suspended_for_camera_ = false;
  theme_scene_cached_ = false;
  return true;
}

UiAction Tab5Ui::poll(
    const Snapshot& snapshot,
    const std::uint64_t now_ms,
    const bool paired) {
  if (paired && room_ != nullptr) {
    const auto utc = currentUnixSeconds(snapshot, now_ms);
    const int offset = snapshot.clock.unix_ms ? snapshot.clock.utc_offset_minutes : 480;
    const bool music = snapshot.bridge_connected && snapshot.assistant.media.status == "playing";
    const bool interrupted = phone_call_active_ || voice_recording_ || snapshot.approval.present ||
        snapshot.companion.awaitingConfirmation() || snapshot.assistant.event.present;
    const auto level = snapshot.telemetry.battery_percent;
    const bool low_battery = level > 0 && level <= 12 && !snapshot.telemetry.charging;
    room_->update(now_ms, {static_cast<std::uint32_t>(utc), offset}, music, interrupted,
                  pet_store_->available() && !pet_store_->transferActive() && !camera_busy_,
                  low_battery);
  }
  return pollTouch(snapshot, now_ms, paired);
}

void Tab5Ui::render(
    const Snapshot& snapshot,
    const std::uint64_t now_ms,
    const bool paired,
    const String& connection_detail,
    const std::uint8_t transfer_progress) {
  if (paired && room_visible_ && page_ == UiPage::Home && !phone_call_active_ &&
      !snapshot.approval.present && !snapshot.companion.awaitingConfirmation() &&
      !snapshot.assistant.event.present) {
    const auto dirty = room_->draw(canvas_, now_ms, !room_drawn_ || !normal_screen_rendered_);
    if (dirty.width && (!region_pixels_ || dirty.width > kRegionBufferWidth)) canvas_.pushSprite(0, 0);
    else if (dirty.width) pushCanvasRegion(dirty);
    room_drawn_ = true;
    normal_screen_rendered_ = true;
    pairing_screen_rendered_ = false;
    return;
  }
  if (room_drawn_) {
    room_drawn_ = false;
    invalidate();
  }
  if (!paired) {
    if (pairing_screen_rendered_ &&
        rendered_connection_detail_ == connection_detail) {
      if (rendered_pairing_code_ != pairing_code_) {
        drawPairingCode();
        rendered_pairing_code_ = pairing_code_;
      }
      return;
    }
  } else {
    // The Tab5 display and streamed speaker output share a tight hardware
    // budget. Preserve the last complete frame while a call is playing, then
    // redraw it atomically when playback finishes.
    if (speech_playback_active_ && normal_screen_rendered_) return;
    const auto minute_bucket = currentUnixSeconds(snapshot, now_ms) / 60;
    const auto next_theme = themeForSnapshot(snapshot, now_ms);
    if (next_theme != active_theme_) {
      active_theme_ = next_theme;
      theme_scene_cached_ = false;
      rendered_theme_motion_frame_ = UINT8_MAX;
    }
    const auto fingerprint = renderFingerprint(
        snapshot,
        connection_detail,
        transfer_progress,
        voice_recording_,
        voice_mode_,
        phone_call_active_,
        camera_busy_,
        page_,
        clipboard_scroll_pixels_,
        minute_bucket);
    if (
        normal_screen_rendered_ && page_ == UiPage::Clipboard &&
        clipboard_scroll_pixels_ != rendered_clipboard_scroll_pixels_) {
      const auto previous_fingerprint = renderFingerprint(
          snapshot,
          connection_detail,
          transfer_progress,
          voice_recording_,
          voice_mode_,
          phone_call_active_,
          camera_busy_,
          page_,
          rendered_clipboard_scroll_pixels_,
          minute_bucket);
      if (previous_fingerprint == rendered_fingerprint_) {
        if (
            now_ms >= last_clipboard_scroll_render_at_ms_ &&
            now_ms - last_clipboard_scroll_render_at_ms_ <
                kClipboardScrollFrameIntervalMs) {
          return;
        }
        drawClipboardViewport(snapshot, false);
        pushClipboardViewport();
        rendered_clipboard_scroll_pixels_ = clipboard_scroll_pixels_;
        last_clipboard_scroll_render_at_ms_ = now_ms;
        rendered_fingerprint_ = fingerprint;
        return;
      }
    }
    if (normal_screen_rendered_ && fingerprint == rendered_fingerprint_) {
      if (!snapshot.approval.present &&
          !snapshot.companion.awaitingConfirmation() &&
          !snapshot.assistant.event.present) {
        if (page_ == UiPage::Focus && snapshot.assistant.focus.active()) {
          const auto focus_second = focusRemainingSeconds(snapshot, now_ms);
          if (focus_second != rendered_focus_second_) {
            drawFocusCountdown(snapshot, now_ms);
            pushCanvasRegion(kFocusCountdownArea);
          }
        }
#if defined(CODEX_HAS_IDLE_PREVIEW)
        if (page_ == UiPage::Home && !phone_call_active_ && idle_preview_visible_) {
          const auto frame = idlePose(now_ms);
          if (idle_preview_frame_ != frame && drawIdlePreviewFrame(frame)) {
            pushCanvasRegion(kIdleArt);
          }
          return;
        }
#endif
        const auto theme_motion_frame = static_cast<std::uint8_t>((now_ms / 700) % 8);
        if ((page_ == UiPage::Home || page_ == UiPage::Music) &&
            !phone_call_active_ &&
            theme_motion_frame != rendered_theme_motion_frame_) {
          const auto scene_rebuilt = drawThemeScene(snapshot, now_ms);
          if (scene_rebuilt) {
            pushCanvasRegion(kThemeSceneArea);
          } else {
            pushThemeMotionRegions(snapshot);
          }
        } else if (phone_call_active_ && room_ == nullptr) {
          const auto frame_index = frameIndex(snapshot, now_ms);
          if (frame_index == rendered_pet_frame_index_) return;
          canvas_.fillRect(
              kPetSpriteArea.x,
              kPetSpriteArea.y,
              kPetSpriteArea.width,
              kPetSpriteArea.height,
              kPanel);
          drawPetFrame(snapshot, frame_index);
          pushCanvasRegion(kPetSpriteArea);
          rendered_pet_frame_index_ = frame_index;
        }
      }
      return;
    }
    rendered_fingerprint_ = fingerprint;
  }
  const auto themed_page =
      page_ == UiPage::Home || page_ == UiPage::More ||
      page_ == UiPage::Music || page_ == UiPage::Clipboard ||
      page_ == UiPage::MacStatus || page_ == UiPage::Notifications ||
      page_ == UiPage::WorkStatus;
  canvas_.fillScreen(
      paired && themed_page && !phone_call_active_
          ? themeBackground(active_theme_)
          : kBackground);
  if (paired) {
    pairing_screen_rendered_ = false;
    drawNormal(snapshot, now_ms, connection_detail, transfer_progress);
    normal_screen_rendered_ = true;
    rendered_task_scroll_pixels_ = task_scroll_pixels_;
    last_task_scroll_render_at_ms_ = now_ms;
    rendered_clipboard_scroll_pixels_ = clipboard_scroll_pixels_;
    last_clipboard_scroll_render_at_ms_ = now_ms;
  } else {
    normal_screen_rendered_ = false;
    drawPairing(connection_detail);
    pairing_screen_rendered_ = true;
    rendered_pairing_code_ = pairing_code_;
    rendered_connection_detail_ = connection_detail;
  }
  canvas_.pushSprite(0, 0);
}

bool Tab5Ui::approvalCanAccept(const Approval& approval) const {
  if (!approval.present || !approval.safe_to_approve || approval.detail.empty() ||
      approval.detail.size() > 96) return false;
  return std::count(approval.detail.begin(), approval.detail.end(), '\n') <= 2;
}

void Tab5Ui::setVoiceRecording(const bool recording, const String& mode) {
  const String next_mode = recording ? mode : "";
  if (voice_recording_ == recording && voice_mode_ == next_mode) return;
  voice_recording_ = recording;
  voice_mode_ = next_mode;
  normal_screen_rendered_ = false;
}

void Tab5Ui::setPhoneCallActive(const bool active) {
  if (phone_call_active_ == active) return;
  phone_call_active_ = active;
  normal_screen_rendered_ = false;
}

void Tab5Ui::setStandaloneStatus(bool enabled, bool wifi_connected, const String& text) {
  if (standalone_enabled_ == enabled && standalone_wifi_connected_ == wifi_connected && standalone_status_ == text) return;
  standalone_enabled_ = enabled;
  standalone_wifi_connected_ = wifi_connected;
  standalone_status_ = text;
  invalidate();
}

void Tab5Ui::setSpeechPlaybackActive(const bool active) {
  if (speech_playback_active_ == active) return;
  speech_playback_active_ = active;
  // Playback may have obscured a partial display transfer. Always restore a
  // complete frame after the speaker becomes idle.
  if (!active) normal_screen_rendered_ = false;
}

void Tab5Ui::setCameraBusy(const bool busy) {
  if (camera_busy_ == busy) return;
  camera_busy_ = busy;
  normal_screen_rendered_ = false;
}

void Tab5Ui::acceptRemotePointer(
    Point point,
    bool down,
    const bool inside,
    const std::int8_t scroll,
    const std::uint64_t now_ms) {
  point.x = std::clamp<std::int16_t>(point.x, 0, kScreenWidth - 1);
  point.y = std::clamp<std::int16_t>(point.y, 0, kScreenHeight - 1);
  if (!inside) down = false;
  remote_pointer_point_ = point;
  remote_pointer_visible_ = inside;
  remote_pointer_down_ = down;
  remote_pointer_received_at_ms_ = now_ms;
  remote_pointer_dirty_ = true;

  const RemotePointerEvent event{
      point,
      down,
      inside,
      static_cast<std::int8_t>(inside ? scroll : 0)};
  if (remote_pointer_queue_size_ > 0) {
    const auto tail = (remote_pointer_queue_head_ + remote_pointer_queue_size_ - 1) %
        kRemotePointerQueueCapacity;
    const auto& pending = remote_pointer_queue_[tail];
    if (pending.down == event.down && pending.inside == event.inside) {
      auto merged = event;
      merged.scroll = static_cast<std::int8_t>(std::clamp<int>(
          static_cast<int>(pending.scroll) + event.scroll, -32, 32));
      remote_pointer_queue_[tail] = merged;
      return;
    }
  }
  if (remote_pointer_queue_size_ == kRemotePointerQueueCapacity) {
    remote_pointer_queue_head_ =
        (remote_pointer_queue_head_ + 1) % kRemotePointerQueueCapacity;
    --remote_pointer_queue_size_;
  }
  const auto index = (remote_pointer_queue_head_ + remote_pointer_queue_size_) %
      kRemotePointerQueueCapacity;
  remote_pointer_queue_[index] = event;
  ++remote_pointer_queue_size_;
}

bool Tab5Ui::beginClipboardThumbnail(
    const String& clipboard_id,
    const String& sha256,
    const std::size_t total_bytes,
    const std::uint16_t width,
    const std::uint16_t height,
    String& error) {
  if (
      !lowercaseHex(clipboard_id, 16) || !lowercaseHex(sha256, 64) ||
      total_bytes < 4 || total_bytes > 24U * 1024U ||
      width != 176 || height != 72) {
    error = "INVALID_CLIPBOARD_THUMBNAIL";
    return false;
  }
  clipboard_thumbnail_transfer_ = {};
  clipboard_thumbnail_transfer_.clipboard_id = clipboard_id;
  clipboard_thumbnail_transfer_.sha256 = sha256;
  clipboard_thumbnail_transfer_.jpeg.reserve(total_bytes);
  clipboard_thumbnail_expected_bytes_ = total_bytes;
  error = "";
  return true;
}

bool Tab5Ui::acceptClipboardThumbnailChunk(
    const String& clipboard_id,
    const String& sha256,
    const std::size_t offset,
    const std::uint8_t* data,
    const std::size_t byte_count,
    String& error) {
  if (
      clipboard_thumbnail_expected_bytes_ == 0 ||
      clipboard_thumbnail_transfer_.clipboard_id != clipboard_id ||
      clipboard_thumbnail_transfer_.sha256 != sha256 ||
      data == nullptr || byte_count == 0 || byte_count > 2'048 ||
      offset != clipboard_thumbnail_transfer_.jpeg.size() ||
      offset + byte_count > clipboard_thumbnail_expected_bytes_) {
    error = "INVALID_CLIPBOARD_THUMBNAIL_CHUNK";
    return false;
  }
  clipboard_thumbnail_transfer_.jpeg.insert(
      clipboard_thumbnail_transfer_.jpeg.end(), data, data + byte_count);
  error = "";
  return true;
}

bool Tab5Ui::commitClipboardThumbnail(
    const String& clipboard_id,
    const String& sha256,
    String& error) {
  auto& transfer = clipboard_thumbnail_transfer_;
  const auto valid = clipboard_thumbnail_expected_bytes_ > 0 &&
      transfer.clipboard_id == clipboard_id && transfer.sha256 == sha256 &&
      transfer.jpeg.size() == clipboard_thumbnail_expected_bytes_ &&
      transfer.jpeg.front() == 0xff && transfer.jpeg[1] == 0xd8 &&
      transfer.jpeg[transfer.jpeg.size() - 2] == 0xff &&
      transfer.jpeg.back() == 0xd9 &&
      sha256Hex(transfer.jpeg.data(), transfer.jpeg.size()) == sha256;
  clipboard_thumbnail_expected_bytes_ = 0;
  if (!valid) {
    transfer = {};
    error = "CLIPBOARD_THUMBNAIL_CHECKSUM_FAILED";
    return false;
  }
  std::size_t destination = clipboard_thumbnail_count_;
  for (std::size_t index = 0; index < clipboard_thumbnail_count_; ++index) {
    if (clipboard_thumbnails_[index].clipboard_id == clipboard_id) {
      destination = index;
      break;
    }
  }
  if (destination == clipboard_thumbnails_.size()) {
    for (std::size_t index = 1; index < clipboard_thumbnails_.size(); ++index) {
      clipboard_thumbnails_[index - 1] = std::move(clipboard_thumbnails_[index]);
    }
    destination = clipboard_thumbnails_.size() - 1;
  } else if (destination == clipboard_thumbnail_count_) {
    ++clipboard_thumbnail_count_;
  }
  clipboard_thumbnails_[destination] = std::move(transfer);
  transfer = {};
  normal_screen_rendered_ = false;
  error = "";
  return true;
}

void Tab5Ui::clearRemotePointer() {
  remote_pointer_visible_ = false;
  remote_pointer_down_ = false;
  remote_pointer_input_down_ = false;
  remote_pointer_queue_head_ = 0;
  remote_pointer_queue_size_ = 0;
  remote_pointer_received_at_ms_ = 0;
  remote_pointer_dirty_ = true;
  if (touch_source_ == TouchSource::Remote) {
    touch_active_ = false;
    touch_source_ = TouchSource::None;
    input_.cancel();
    page_touch_active_ = false;
    page_touch_action_ = {};
  }
}

void Tab5Ui::renderRemotePointer(const std::uint64_t now_ms) {
  if (
      remote_pointer_visible_ &&
      remote_pointer_received_at_ms_ != 0 &&
      now_ms >= remote_pointer_received_at_ms_ &&
      now_ms - remote_pointer_received_at_ms_ > kRemotePointerTimeoutMs) {
    remote_pointer_visible_ = false;
    remote_pointer_down_ = false;
    remote_pointer_dirty_ = true;
  }
  if (
      !remote_pointer_dirty_ &&
      (!remote_pointer_drawn_ ||
       now_ms - remote_pointer_rendered_at_ms_ < kRemotePointerRenderIntervalMs)) {
    return;
  }
  const auto bounds_for = [](const Point point) {
    const auto x = std::clamp<std::int16_t>(point.x - 2, 0, kScreenWidth - 1);
    const auto y = std::clamp<std::int16_t>(point.y - 2, 0, kScreenHeight - 1);
    return Rect{
        x,
        y,
        static_cast<std::int16_t>(std::min<std::int32_t>(22, kScreenWidth - x)),
        static_cast<std::int16_t>(std::min<std::int32_t>(28, kScreenHeight - y))};
  };
  if (remote_pointer_drawn_) {
    pushCanvasRegion(bounds_for(rendered_remote_pointer_point_));
    remote_pointer_drawn_ = false;
  }
  if (remote_pointer_visible_) {
    const auto x = remote_pointer_point_.x;
    const auto y = remote_pointer_point_.y;
    const auto color = remote_pointer_down_ ? kBlue : kText;
    M5.Display.startWrite();
    M5.Display.fillTriangle(x, y, x, y + 22, x + 16, y + 16, color);
    M5.Display.drawTriangle(x, y, x, y + 22, x + 16, y + 16, kBackground);
    M5.Display.drawLine(x + 8, y + 17, x + 14, y + 25, kBackground);
    M5.Display.drawLine(x + 9, y + 16, x + 15, y + 24, color);
    M5.Display.endWrite();
    rendered_remote_pointer_point_ = remote_pointer_point_;
    remote_pointer_drawn_ = true;
  }
  remote_pointer_dirty_ = false;
  remote_pointer_rendered_at_ms_ = now_ms;
}

void Tab5Ui::invalidate() {
  normal_screen_rendered_ = false;
  pairing_screen_rendered_ = false;
  rendered_fingerprint_ = 0;
}

UiAction Tab5Ui::pollTouch(
    const Snapshot& snapshot,
    const std::uint64_t now_ms,
    const bool paired) {
  const auto count = M5.Touch.getCount();
  if (count > 0) {
    const auto detail = M5.Touch.getDetail(0);
    const Point point{
        static_cast<std::int16_t>(std::clamp<std::int32_t>(detail.x, 0, kScreenWidth - 1)),
        static_cast<std::int16_t>(std::clamp<std::int32_t>(detail.y, 0, kScreenHeight - 1)),
    };
    const auto released = detail.wasReleased();
    const auto pressed = detail.wasPressed();
    const auto phase = released ? TouchPhase::Released
                                : (pressed ? TouchPhase::Pressed
                                           : TouchPhase::Moved);
    if (touch_source_ == TouchSource::Remote) clearRemotePointer();
    return dispatchTouch(
        snapshot, now_ms, paired, point, phase, TouchSource::Physical);
  }
  if (touch_active_ && touch_source_ == TouchSource::Physical) {
    return dispatchTouch(
        snapshot,
        now_ms,
        paired,
        last_touch_,
        TouchPhase::Released,
        TouchSource::Physical);
  }
  if (remote_pointer_queue_size_ > 0) {
    const auto event = remote_pointer_queue_[remote_pointer_queue_head_];
    remote_pointer_queue_head_ =
        (remote_pointer_queue_head_ + 1) % kRemotePointerQueueCapacity;
    --remote_pointer_queue_size_;
    if (event.scroll != 0 && event.inside && page_ == UiPage::Clipboard) {
      const auto maximum_scroll = std::max<std::int32_t>(
          0,
          static_cast<std::int32_t>(snapshot.assistant.clipboard.items.size()) *
                  kClipboardRowStride -
              kClipboardListArea.height);
      clipboard_scroll_pixels_ = static_cast<std::int16_t>(std::clamp<std::int32_t>(
          static_cast<std::int32_t>(clipboard_scroll_pixels_) -
              static_cast<std::int32_t>(event.scroll) * 32,
          0,
          maximum_scroll));
      normal_screen_rendered_ = false;
      if (!event.down && !remote_pointer_input_down_) return {};
    }
    if (!event.inside) {
      if (!remote_pointer_input_down_) return {};
      remote_pointer_input_down_ = false;
      return dispatchTouch(
          snapshot,
          now_ms,
          paired,
          last_touch_,
          TouchPhase::Released,
          TouchSource::Remote);
    }
    if (!event.down && !remote_pointer_input_down_) return {};
    const auto phase = event.down
        ? (remote_pointer_input_down_ ? TouchPhase::Moved : TouchPhase::Pressed)
        : TouchPhase::Released;
    remote_pointer_input_down_ = event.down;
    return dispatchTouch(
        snapshot, now_ms, paired, event.point, phase, TouchSource::Remote);
  }
  if (
      remote_pointer_input_down_ &&
      remote_pointer_received_at_ms_ != 0 &&
      now_ms >= remote_pointer_received_at_ms_ &&
      now_ms - remote_pointer_received_at_ms_ > kRemotePointerTimeoutMs) {
    remote_pointer_input_down_ = false;
    return dispatchTouch(
        snapshot,
        now_ms,
        paired,
        last_touch_,
        TouchPhase::Released,
        TouchSource::Remote);
  }
  return {};
}

UiAction Tab5Ui::dispatchTouch(
    const Snapshot& snapshot,
    const std::uint64_t now_ms,
    const bool paired,
    const Point point,
    const TouchPhase phase,
    const TouchSource source) {
  last_touch_ = point;
  const auto released = phase == TouchPhase::Released;
  const auto pressed = phase == TouchPhase::Pressed;
  if (pressed) {
    touch_start_ = point;
    touch_moved_ = false;
  } else if (
      std::abs(point.x - touch_start_.x) > 12 ||
      std::abs(point.y - touch_start_.y) > 12) {
    touch_moved_ = true;
  }
  touch_active_ = !released;
  touch_source_ = released ? TouchSource::None : source;
  if (!paired) {
    if (released) {
      pairing_released_at_ = now_ms;
      return {};
    }
    if (!pressed) return {};
    if (pairing_touch_latched_) {
      if (pairing_released_at_ == 0 || now_ms - pairing_released_at_ < 40) {
        return {};
      }
      pairing_touch_latched_ = false;
    }
    pairing_touch_latched_ = true;
    pairing_released_at_ = 0;
    return pairingTouch(point, phase);
  }
  const auto confirmation_visible =
      snapshot.approval.present ||
      snapshot.companion.awaitingConfirmation();
  const auto safe = snapshot.companion.awaitingConfirmation() ||
      approvalCanAccept(snapshot.approval);
  if (confirmation_visible) {
    return mapInputAction(input_.onTouch(
        phase, point, now_ms, true, safe));
  }
  if (room_visible_ && page_ == UiPage::Home && !phone_call_active_ &&
      !snapshot.assistant.event.present) {
    input_.cancel();
    page_touch_active_ = false;
    const auto action = room_->touch(point, phase, now_ms);
    if (action == RoomAction::Call) return {UiActionType::VoiceStart, "phone"};
    if (action == RoomAction::Tools) {
      room_visible_ = false;
      invalidate();
    }
    return {};
  }
  if (phone_call_active_ && room_ != nullptr && !snapshot.assistant.event.present) {
    if (pressed && (kPhoneCallButton.contains(point) || kPetSpriteArea.contains(point)))
      return {UiActionType::VoiceEndCall, {}};
    return {};
  }
  const auto was_page_touch = page_touch_active_;
  const auto page_action = pageTouch(snapshot, point, phase, now_ms);
  if (was_page_touch || page_touch_active_ || page_action.type != UiActionType::None) {
    input_.cancel();
    return page_action;
  }
  if (page_ != UiPage::Home || snapshot.assistant.event.present) return {};
  const auto input_action = input_.onTouch(
      phase, point, now_ms, false, safe);
  if (
      released && input_action.type == ActionType::LookAt && !touch_moved_ &&
      kThemeSceneArea.contains(touch_start_) &&
      kThemeSceneArea.contains(point)) {
    return phone_call_active_
        ? UiAction{UiActionType::VoiceEndCall, {}}
        : UiAction{UiActionType::VoiceStart, "phone"};
  }
  return mapInputAction(input_action);
}

UiAction Tab5Ui::pageTouch(
    const Snapshot& snapshot,
    const Point point,
    const TouchPhase phase,
    const std::uint64_t) {
  if (page_ == UiPage::Clipboard && !snapshot.assistant.event.present) {
    const auto maximum_scroll = std::max<std::int32_t>(
        0,
        static_cast<std::int32_t>(snapshot.assistant.clipboard.items.size()) *
                kClipboardRowStride -
            kClipboardListArea.height);
    if (phase == TouchPhase::Pressed && kClipboardListArea.contains(point)) {
      clipboard_touch_active_ = true;
      clipboard_touch_start_y_ = point.y;
      clipboard_scroll_start_pixels_ = clipboard_scroll_pixels_;
      page_touch_active_ = false;
      return {};
    }
    if (phase == TouchPhase::Moved && clipboard_touch_active_) {
      clipboard_scroll_pixels_ = static_cast<std::int16_t>(std::clamp<std::int32_t>(
          static_cast<std::int32_t>(clipboard_scroll_start_pixels_) +
              clipboard_touch_start_y_ - point.y,
          0,
          maximum_scroll));
      normal_screen_rendered_ = false;
      return {};
    }
    if (phase == TouchPhase::Released && clipboard_touch_active_) {
      clipboard_touch_active_ = false;
      if (touch_moved_ || !kClipboardListArea.contains(point)) return {};
      const auto content_y = point.y - kClipboardListArea.y + clipboard_scroll_pixels_;
      const auto index = static_cast<std::size_t>(content_y / kClipboardRowStride);
      const auto row_y = content_y % kClipboardRowStride;
      if (
          row_y < 100 &&
          index < snapshot.assistant.clipboard.items.size()) {
        return {
            UiActionType::ClipboardCopy,
            String(snapshot.assistant.clipboard.items[index].id.c_str())};
      }
      return {};
    }
  }
  if (phase == TouchPhase::Moved) return {};
  if (phase == TouchPhase::Released) {
    if (!page_touch_active_) return {};
    const auto bounds = page_touch_bounds_;
    const auto action = page_touch_action_;
    page_touch_active_ = false;
    page_touch_action_ = {};
    if (touch_moved_ || !bounds.contains(point)) return {};
    if (action.type == UiActionType::Navigate) {
      if (action.value == "home") navigate(UiPage::Home);
      else if (action.value == "focus") navigate(UiPage::Focus);
      else if (action.value == "record") navigate(UiPage::Record);
      else if (action.value == "scenes") navigate(UiPage::Scenes);
      else if (action.value == "more") navigate(UiPage::More);
      else if (action.value == "music") navigate(UiPage::Music);
      else if (action.value == "clipboard") navigate(UiPage::Clipboard);
      else if (action.value == "mac-status") navigate(UiPage::MacStatus);
      else if (action.value == "notifications") navigate(UiPage::Notifications);
      else if (action.value == "work") navigate(UiPage::WorkStatus);
    }
    return action;
  }

  auto latch = [this](const Rect bounds, const UiAction action) {
    page_touch_active_ = true;
    page_touch_bounds_ = bounds;
    page_touch_action_ = action;
  };
  if (snapshot.assistant.event.present) {
    const auto count = std::max<std::size_t>(
        1, std::min<std::size_t>(snapshot.assistant.event.actions.size(), 4));
    const auto gap = 16;
    const auto width = static_cast<std::int16_t>(
        (kEventCard.width - 80 - gap * (count - 1)) / count);
    for (std::size_t index = 0; index < count; ++index) {
      const Rect bounds{
          static_cast<std::int16_t>(kEventCard.x + 40 + index * (width + gap)),
          548,
          width,
          92};
      if (bounds.contains(point)) {
        latch(bounds, eventAction(snapshot, index));
        return {};
      }
    }
    return {};
  }

  if (page_ != UiPage::Home && kBackButton.contains(point)) {
    if (
        page_ == UiPage::Record && voice_recording_ &&
        voice_mode_ == "assistant") {
      latch(kBackButton, {UiActionType::VoiceStop, "assistant"});
    } else {
      latch(
          kBackButton,
          {UiActionType::Navigate,
           page_ == UiPage::Music || page_ == UiPage::Clipboard ||
                   page_ == UiPage::MacStatus ||
                   page_ == UiPage::Notifications ||
                   page_ == UiPage::WorkStatus
               ? "more"
               : "home"});
    }
    return {};
  }
  if (page_ == UiPage::Home) {
    if (room_ != nullptr && !phone_call_active_ && kGeminChoice.contains(point)) {
      room_visible_ = true;
      invalidate();
      return {};
    }
#if defined(CODEX_HAS_IDLE_PREVIEW)
    if (!phone_call_active_ && phase == TouchPhase::Pressed &&
        (kThemeChoice.contains(point) || kGeminChoice.contains(point))) {
      const bool preview = kGeminChoice.contains(point);
      // A mode choice is idempotent. Consume the rest of this gesture so a
      // slight finger drift neither cancels it nor starts a phone call.
      latch(preview ? kGeminChoice : kThemeChoice, {});
      if (idle_preview_visible_ != preview) {
        idle_preview_visible_ = preview;
        invalidate();
      }
      return {};
    }
#endif
    if (!phone_call_active_ && kHomeScenesButton.contains(point)) {
      latch(kHomeScenesButton, {UiActionType::Navigate, "scenes"});
    } else if (!phone_call_active_ && kHomeMoreButton.contains(point)) {
      latch(kHomeMoreButton, {UiActionType::Navigate, "more"});
    }
    return {};
  }
  if (page_ == UiPage::Focus) {
    if (!snapshot.assistant.focus.active()) {
      const auto count = std::min<std::size_t>(
          snapshot.assistant.focus_presets.size(), 8);
      for (std::size_t index = 0; index < count; ++index) {
        const Rect bounds{
            static_cast<std::int16_t>(170 + (index % 2) * 470),
            static_cast<std::int16_t>(330 + (index / 2) * 78),
            440,
            66};
        if (bounds.contains(point)) {
          latch(
              bounds,
              {UiActionType::FocusStart,
               String(snapshot.assistant.focus_presets[index].id.c_str())});
          return {};
        }
      }
    } else if (kFocusPrimaryButton.contains(point)) {
      latch(
          kFocusPrimaryButton,
          {snapshot.assistant.focus.status == "paused"
               ? UiActionType::FocusResume
               : UiActionType::FocusPause,
           {}});
    } else if (kFocusSecondaryButton.contains(point)) {
      latch(kFocusSecondaryButton, {UiActionType::FocusSkip, {}});
    } else if (kFocusTertiaryButton.contains(point)) {
      latch(kFocusTertiaryButton, {UiActionType::FocusStop, {}});
    }
    return {};
  }
  if (page_ == UiPage::Record && kRecordVoiceButton.contains(point)) {
    latch(
        kRecordVoiceButton,
        voice_recording_ && voice_mode_ == "assistant"
            ? UiAction{UiActionType::VoiceStop, "assistant"}
            : UiAction{UiActionType::VoiceStart, "assistant"});
    return {};
  }
  if (page_ == UiPage::Scenes) {
    const auto count = std::min<std::size_t>(snapshot.assistant.scenes.size(), 8);
    for (std::size_t index = 0; index < count; ++index) {
      const Rect bounds{
          static_cast<std::int16_t>(170 + (index % 2) * 470),
          static_cast<std::int16_t>(176 + (index / 2) * 116),
          440,
          94};
      if (bounds.contains(point)) {
        latch(
            bounds,
            {UiActionType::SceneRun,
             String(snapshot.assistant.scenes[index].id.c_str())});
        return {};
      }
    }
    return {};
  }
  if (page_ == UiPage::More) {
    if (kMoreMusicButton.contains(point)) {
      latch(kMoreMusicButton, {UiActionType::Navigate, "music"});
    } else if (kMoreClipboardButton.contains(point)) {
      latch(kMoreClipboardButton, {UiActionType::Navigate, "clipboard"});
    } else if (kMoreMacStatusButton.contains(point)) {
      latch(kMoreMacStatusButton, {UiActionType::Navigate, "mac-status"});
    } else if (kMoreNotificationsButton.contains(point)) {
      latch(kMoreNotificationsButton, {UiActionType::Navigate, "notifications"});
    } else if (kMoreWorkButton.contains(point)) {
      latch(kMoreWorkButton, {UiActionType::Navigate, "work"});
    } else if (kMoreCameraButton.contains(point)) {
      latch(kMoreCameraButton, {UiActionType::CameraCapture, {}});
    }
    return {};
  }
  if (page_ == UiPage::Music) {
    if (kMediaPreviousButton.contains(point)) {
      latch(kMediaPreviousButton, {UiActionType::MediaControl, "previous"});
    } else if (kMediaPlayButton.contains(point)) {
      latch(
          kMediaPlayButton,
          {UiActionType::MediaControl,
           snapshot.assistant.media.status == "playing" ? "pause" : "play"});
    } else if (kMediaNextButton.contains(point)) {
      latch(kMediaNextButton, {UiActionType::MediaControl, "next"});
    }
    return {};
  }
  return {};
}

UiAction Tab5Ui::eventAction(
    const Snapshot& snapshot,
    const std::size_t action_index) {
  const auto& event = snapshot.assistant.event;
  const auto action = action_index < event.actions.size()
      ? event.actions[action_index]
      : std::string("dismiss");
  if (action == "complete") {
    return {UiActionType::ReminderComplete, String(event.subject_id.c_str())};
  }
  if (action == "snooze-10" || action == "snooze-60") {
    return {
        UiActionType::ReminderSnooze,
        String(event.subject_id.c_str()),
        action == "snooze-60" ? "1h" : "10m"};
  }
  if (action == "start-focus") {
    if (!event.subject_id.empty()) {
      return {
          UiActionType::FocusStart,
          String(event.subject_id.c_str()),
          String(event.id.c_str())};
    }
    return {UiActionType::Navigate, "focus"};
  }
  if (action == "dismiss" && event.type == "reminder.due" &&
      !event.subject_id.empty()) {
    return {UiActionType::ReminderDismiss, String(event.subject_id.c_str())};
  }
  return {UiActionType::EventDismiss, String(event.id.c_str())};
}

void Tab5Ui::navigate(const UiPage page) {
  if (page_ == page) return;
  page_ = page;
  normal_screen_rendered_ = false;
  rendered_focus_second_ = UINT64_MAX;
}

UiAction Tab5Ui::mapInputAction(const InputAction& action) {
  switch (action.type) {
    case ActionType::PreviousPet: return {UiActionType::PreviousPet, {}};
    case ActionType::NextPet: return {UiActionType::NextPet, {}};
    case ActionType::AcceptApproval: return {UiActionType::AcceptApproval, {}};
    case ActionType::DeclineApproval: return {UiActionType::DeclineApproval, {}};
    case ActionType::LookAt:
      look_degrees_ = action.look_degrees;
      look_until_ = millis() + 850;
      return {};
    case ActionType::None: return {};
  }
  return {};
}

UiAction Tab5Ui::pairingTouch(const Point point, const TouchPhase phase) {
  // Pairing keys are harmless and should react at the initial contact point.
  // Waiting for release makes short taps easy to lose during a full-screen
  // update and allows finger drift to select a neighboring key.
  if (phase != TouchPhase::Pressed || point.y < kKeyY ||
      point.y >= kKeyY + kKeyHeight * 4 || point.x < kKeyX ||
      point.x >= kKeyX + kKeyWidth * 3) {
    return {};
  }
  const auto column = (point.x - kKeyX) / kKeyWidth;
  const auto row = (point.y - kKeyY) / kKeyHeight;
  if (row < 3) {
    if (pairing_code_.length() < 6) {
      pairing_code_ += static_cast<char>('1' + row * 3 + column);
    }
    return {};
  }
  if (column == 0) {
    pairing_code_ = "";
  } else if (column == 1) {
    if (pairing_code_.length() < 6) pairing_code_ += '0';
  } else if (pairing_code_.length() == 6) {
    const auto code = pairing_code_;
    pairing_code_ = "";
    return {UiActionType::SubmitPairingCode, code};
  }
  return {};
}

void Tab5Ui::drawPairingCode() {
  M5.Display.startWrite();
  M5.Display.setFont(&fonts::efontCN_16);
  M5.Display.setTextDatum(top_center);
  M5.Display.fillRoundRect(430, 150, 420, 48, 12, kPanel);
  M5.Display.setTextColor(kOrange, kPanel);
  M5.Display.setTextSize(2);
  M5.Display.drawString(pairing_code_, kScreenWidth / 2, 160);
  M5.Display.setTextSize(1);
  M5.Display.setTextDatum(top_left);
  M5.Display.endWrite();
}

void Tab5Ui::drawNormal(
    const Snapshot& snapshot,
    const std::uint64_t now_ms,
    const String& connection_detail,
    const std::uint8_t transfer_progress) {
  drawStatus(snapshot, now_ms, connection_detail);
  if (snapshot.approval.present) {
    drawApproval(snapshot.approval);
    return;
  }
  if (snapshot.companion.awaitingConfirmation()) {
    drawCompanionCommand(snapshot.companion);
    return;
  }
  if (snapshot.assistant.event.present) {
    drawAssistantEvent(snapshot.assistant.event);
    return;
  }
  if (phone_call_active_) {
    drawPetPanel(snapshot, now_ms);
    drawConversation(snapshot, connection_detail);
    return;
  }
  switch (page_) {
    case UiPage::Home:
      drawHome(snapshot, now_ms);
      if (transfer_progress > 0 && transfer_progress < 100) {
        canvas_.setTextDatum(middle_center);
        canvas_.setTextColor(kOrange, kPanel);
        canvas_.drawString(
            "同步 " + String(transfer_progress) + "%", 292, 606);
        canvas_.setTextDatum(top_left);
      }
      break;
    case UiPage::Focus: drawFocusPage(snapshot, now_ms); break;
    case UiPage::Record: drawRecordPage(snapshot, now_ms); break;
    case UiPage::Scenes: drawScenesPage(snapshot); break;
    case UiPage::More: drawMorePage(snapshot); break;
    case UiPage::Music: drawMusicPage(snapshot, now_ms); break;
    case UiPage::Clipboard: drawClipboardPage(snapshot); break;
    case UiPage::MacStatus: drawMacStatusPage(snapshot); break;
    case UiPage::Notifications: drawNotificationsPage(snapshot); break;
    case UiPage::WorkStatus: drawWorkStatusPage(snapshot); break;
  }
}

void Tab5Ui::drawPetPanel(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  canvas_.fillRoundRect(
      kPetArea.x, kPetArea.y, kPetArea.width, kPetArea.height, 20, kPanel);
  if (room_ != nullptr) {
    room_->drawPortrait(canvas_, 100, 196);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(kText, kPanel);
    canvas_.drawString("大肥鱼", 228, 510);
    drawActionButton(kPhoneCallButton, phone_call_active_ ? "挂断" : "呼叫", kRed);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextDatum(top_left);
    return;
  }
  drawPet(snapshot, now_ms);
  canvas_.fillRoundRect(
      kPreviousPetButton.x, kPreviousPetButton.y,
      kPreviousPetButton.width, kPreviousPetButton.height, 14, kPanelLight);
  canvas_.fillRoundRect(
      kNextPetButton.x, kNextPetButton.y,
      kNextPetButton.width, kNextPetButton.height, 14, kPanelLight);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(kText, kPanelLight);
  drawChevron(kPreviousPetButton, false);
  drawChevron(kNextPetButton, true);
  canvas_.fillRoundRect(
      kPhoneCallButton.x, kPhoneCallButton.y,
      kPhoneCallButton.width, kPhoneCallButton.height, 14,
      phone_call_active_ ? kRed : kGreen);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kText, phone_call_active_ ? kRed : kGreen);
  canvas_.drawString(
      phone_call_active_ ? "挂断" : "呼叫",
      kPhoneCallButton.x + kPhoneCallButton.width / 2,
      kPhoneCallButton.y + kPhoneCallButton.height / 2);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::describeIdlePreview(JsonObject result) const {
  if (room_) room_->describe(result);
  else result["lifeReady"] = false;
  result["lifeVisible"] = room_drawn_;
#if defined(CODEX_HAS_IDLE_PREVIEW)
  result["idlePreviewSelected"] = idle_preview_visible_;
  result["idlePoseDraws"] = idle_preview_draws_;
  result["idleBlinkDraws"] = idle_preview_blinks_;
#else
  (void)result;
#endif
}

#if defined(CODEX_HAS_IDLE_PREVIEW)
bool Tab5Ui::drawIdlePreviewFrame(const std::uint8_t frame) {
  const auto& image = gemin_idle::frames[frame];
  if (!canvas_.drawJpg(image.data, image.bytes, kIdleArt.x, kIdleArt.y)) return false;
  if (frame != idle_preview_frame_) {
    ++idle_preview_draws_;
    if (frame == gemin_idle::closed_frame) ++idle_preview_blinks_;
  }
  idle_preview_frame_ = frame;
  return true;
}

void Tab5Ui::drawIdlePreviewSwitch() {
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(middle_center);
  auto choice = [this](const Rect& r, const char* label, bool selected) {
    const auto bg = selected ? kBlue : kPanel;
    canvas_.fillRoundRect(r.x, r.y, r.width, r.height, 12, bg);
    canvas_.drawRoundRect(r.x, r.y, r.width, r.height, 12, kText);
    canvas_.setTextColor(selected ? kBackground : kText, bg);
    canvas_.drawString(label, r.x + r.width / 2, r.y + r.height / 2);
  };
  choice(kThemeChoice, "原主题", !idle_preview_visible_);
  choice(kGeminChoice, room_ != nullptr ? "回家" : "大肥鱼", idle_preview_visible_);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextDatum(top_left);
}
#endif

void Tab5Ui::drawHome(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
#if defined(CODEX_HAS_IDLE_PREVIEW)
  if (idle_preview_visible_) {
    canvas_.fillRect(kThemeSceneArea.x, kThemeSceneArea.y, kThemeSceneArea.width,
                     kThemeSceneArea.height, kIdlePaper);
    drawIdlePreviewFrame(idlePose(now_ms));
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(1);
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(kPanel, kIdlePaper);
    canvas_.drawString("gemin的大肥鱼", 210, 642);
    drawIdlePreviewSwitch();
  } else
#endif
  {
    drawThemeScene(snapshot, now_ms);
  }
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  drawThemeCardFrame(kHomeOverviewCard);
  canvas_.drawFastVLine(698, 108, 208, panel_light);
  canvas_.drawFastVLine(1016, 108, 208, panel_light);
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextDatum(top_center);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kText, panel);
  canvas_.drawString("接下来", 565, 108);
  canvas_.drawFastHLine(468, 148, 194, border);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextDatum(top_left);

  const auto& reminder = snapshot.assistant.next_reminder;
  const auto& calendar = snapshot.assistant.calendar.next_event;
  const auto use_reminder = reminder.present &&
      (!calendar.present || reminder.due_at <= calendar.starts_at);
  if (use_reminder || calendar.present) {
    const auto timestamp = use_reminder ? reminder.due_at : calendar.starts_at;
    const auto title = use_reminder
        ? String(reminder.text.c_str())
        : String(calendar.title.c_str());
    canvas_.setTextColor(use_reminder ? kOrange : accent, panel);
    canvas_.drawString(use_reminder ? "提醒" : "日程", 468, 172);
    canvas_.setTextColor(kText, panel);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(1);
    drawWrapped(title, 468, 204, 194, 2, 34);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextSize(1);
    canvas_.setTextColor(kMuted, panel);
    canvas_.drawString(
        formatLocalTime(timestamp, snapshot.clock.utc_offset_minutes),
        468,
        300);
  } else {
    drawFeatherIcon(565, 206);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextDatum(top_center);
    canvas_.setTextColor(kText, panel);
    canvas_.setTextSize(1);
    canvas_.drawString("今天暂无提醒", 565, 266);
    canvas_.setFont(&fonts::efontCN_16);
  }
  canvas_.setTextDatum(top_left);

  drawQuota(snapshot);
  for (const auto& button : {kHomeScenesButton, kHomeMoreButton}) {
    canvas_.fillRoundRect(
        button.x, button.y, button.width, button.height, 14, panel_light);
    canvas_.drawRoundRect(
        button.x, button.y, button.width, button.height, 14, border);
    canvas_.drawRoundRect(
        button.x + 3, button.y + 3,
        button.width - 6, button.height - 6, 11, panel);
  }
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextDatum(middle_left);
  canvas_.setTextColor(kText, panel_light);
  canvas_.setTextSize(1);
  canvas_.drawString("场景", 1130, 164);
  canvas_.drawString("更多", 1130, 272);
  canvas_.setTextColor(border, panel_light);
  canvas_.drawCircle(1080, 164, 22, border);
  canvas_.drawLine(1071, 174, 1071, 158, border);
  canvas_.drawLine(1071, 158, 1080, 150, border);
  canvas_.drawLine(1080, 150, 1089, 158, border);
  canvas_.drawLine(1089, 158, 1089, 174, border);
  canvas_.drawFastHLine(1067, 174, 26, border);
  canvas_.drawCircle(1080, 272, 22, border);
  canvas_.fillCircle(1072, 272, 3, border);
  canvas_.fillCircle(1080, 272, 3, border);
  canvas_.fillCircle(1088, 272, 3, border);
  canvas_.drawLine(1214, 158, 1222, 164, border);
  canvas_.drawLine(1222, 164, 1214, 170, border);
  canvas_.drawLine(1214, 266, 1222, 272, border);
  canvas_.drawLine(1222, 272, 1214, 278, border);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextDatum(top_left);

  drawWeatherCard(snapshot.assistant.weather);
  drawQuoteCard(snapshot.assistant.quote);
  canvas_.setTextColor(kMuted, panel);
  canvas_.setTextSize(1);
}

void Tab5Ui::drawThemeCardFrame(const Rect& bounds) {
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  canvas_.fillRoundRect(
      bounds.x, bounds.y, bounds.width, bounds.height, 18, panel);
  canvas_.drawRoundRect(
      bounds.x, bounds.y, bounds.width, bounds.height, 18, border);
  canvas_.drawRoundRect(
      bounds.x + 4, bounds.y + 4,
      bounds.width - 8, bounds.height - 8, 15, panel_light);

  const auto center_x = static_cast<std::int16_t>(bounds.x + bounds.width / 2);
  for (const auto x : {
           static_cast<std::int16_t>(bounds.x + 14),
           center_x,
           static_cast<std::int16_t>(bounds.x + bounds.width - 14)}) {
    canvas_.drawLine(x - 4, bounds.y + 4, x, bounds.y, border);
    canvas_.drawLine(x, bounds.y, x + 4, bounds.y + 4, border);
  }
  canvas_.drawLine(bounds.x + 8, bounds.y + 14, bounds.x + 14, bounds.y + 8, border);
  canvas_.drawLine(
      bounds.x + bounds.width - 15,
      bounds.y + 8,
      bounds.x + bounds.width - 9,
      bounds.y + 14,
      border);
}

void Tab5Ui::drawThemeCrest(const std::int16_t x, const std::int16_t y) {
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  canvas_.drawCircle(x, y, 15, border);
  canvas_.drawCircle(x, y, 8, accent);
  canvas_.drawLine(x, y - 21, x, y + 21, border);
  canvas_.drawLine(x - 21, y, x + 21, y, border);
  canvas_.drawLine(x - 11, y - 11, x + 11, y + 11, border);
  canvas_.drawLine(x + 11, y - 11, x - 11, y + 11, border);
  canvas_.fillCircle(x, y, 3, accent);
}

void Tab5Ui::drawFeatherIcon(const std::int16_t x, const std::int16_t y) {
  const auto panel = themePanel(active_theme_);
  const auto border = themeBorder(active_theme_);
  canvas_.drawCircle(x, y, 40, themePanelLight(active_theme_));
  canvas_.drawLine(x - 25, y + 25, x + 24, y - 24, border);
  for (std::int16_t offset = -14; offset <= 14; offset += 7) {
    const auto spine_x = static_cast<std::int16_t>(x + offset);
    const auto spine_y = static_cast<std::int16_t>(y - offset);
    canvas_.drawLine(spine_x, spine_y, spine_x - 18, spine_y - 4, border);
    canvas_.drawLine(spine_x, spine_y, spine_x + 5, spine_y + 17, border);
  }
  canvas_.fillCircle(x - 27, y + 27, 2, border);
  canvas_.drawCircle(x, y, 33, panel);
  canvas_.drawFastHLine(x + 34, y - 28, 8, border);
  canvas_.drawFastVLine(x + 38, y - 32, 8, border);
}

bool Tab5Ui::drawThemeScene(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  if (theme_scene_pixels_ == nullptr) return false;
  const auto celebrating = active_theme_ == DeskTheme::TidalSanctuary &&
      snapshot.state == PresentationState::Completed;
  bool rebuilt = false;
  if (!theme_scene_cached_ || cached_theme_ != active_theme_ ||
      cached_theme_celebrating_ != celebrating) {
    const auto* path = themeAssetPath(active_theme_, celebrating);
    bool drawn = false;
    if (path != nullptr && bundled_pet_ready_) {
      auto file = SPIFFS.open(path, FILE_READ);
      if (file && !file.isDirectory() && file.size() >= 1'024 &&
          file.size() <= 96 * 1'024) {
        theme_asset_buffer_.resize(file.size());
        const auto read = file.read(
            theme_asset_buffer_.data(), theme_asset_buffer_.size());
        drawn = read == theme_asset_buffer_.size() &&
            canvas_.drawJpg(
                theme_asset_buffer_.data(),
                theme_asset_buffer_.size(),
                kThemeSceneArea.x,
                kThemeSceneArea.y);
      }
      file.close();
      theme_asset_buffer_.clear();
    }
    if (!drawn) drawStandbyScene(snapshot, now_ms);
    canvas_.readRect(
        kThemeSceneArea.x,
        kThemeSceneArea.y,
        kThemeSceneArea.width,
        kThemeSceneArea.height,
        theme_scene_pixels_);
    cached_theme_ = active_theme_;
    cached_theme_celebrating_ = celebrating;
    theme_scene_cached_ = true;
    rebuilt = true;
  } else {
    canvas_.pushImage(
        kThemeSceneArea.x,
        kThemeSceneArea.y,
        kThemeSceneArea.width,
        kThemeSceneArea.height,
        theme_scene_pixels_);
  }
  drawThemeMotion(snapshot, now_ms);
#if defined(CODEX_HAS_IDLE_PREVIEW)
  if (page_ == UiPage::Home) drawIdlePreviewSwitch();
#else
  if (page_ == UiPage::Home && room_ != nullptr) drawActionButton(kGeminChoice, "回家", kBlue);
#endif
  rendered_theme_motion_frame_ = static_cast<std::uint8_t>((now_ms / 700) % 8);
  return rebuilt;
}

void Tab5Ui::drawThemeMotion(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  const auto frame = static_cast<std::uint8_t>((now_ms / 700) % 8);
  const auto accent = themeAccent(active_theme_);
  if (active_theme_ == DeskTheme::TidalSanctuary) {
    constexpr std::int16_t xs[]{38, 92, 360, 386};
    constexpr std::int16_t ys[]{170, 604, 142, 534};
    for (std::size_t index = 0; index < 4; ++index) {
      const auto drift = static_cast<std::int16_t>((frame + index * 2) % 8);
      canvas_.fillCircle(xs[index] + drift, ys[index] - drift * 2, 2, kText);
    }
    canvas_.drawArc(210, 604, 72 + frame * 2, 70 + frame * 2, 205, 335, accent);
    canvas_.drawArc(210, 604, 104 + frame * 2, 102 + frame * 2, 210, 330, accent);
  } else if (active_theme_ == DeskTheme::CrimsonTheater) {
    constexpr std::int16_t xs[]{26, 78, 356, 392, 324};
    constexpr std::int16_t ys[]{162, 580, 130, 508, 632};
    for (std::size_t index = 0; index < 5; ++index) {
      const auto drift = static_cast<std::int16_t>((frame * 3 + index * 5) % 18);
      const auto x = xs[index] + drift / 2;
      const auto y = ys[index] + drift;
      canvas_.fillTriangle(x, y - 4, x + 4, y, x, y + 5, accent);
    }
    canvas_.fillCircle(174, 206, 2 + frame % 3, kOrange);
  } else if (active_theme_ == DeskTheme::AbyssalHunt) {
    constexpr std::int16_t xs[]{28, 74, 354, 394, 332};
    for (std::size_t index = 0; index < 5; ++index) {
      const auto y = static_cast<std::int16_t>(100 + ((frame * 64 + index * 123) % 560));
      canvas_.drawLine(xs[index], y, xs[index] - 9, y + 24, index == 2 ? accent : kMuted);
    }
    canvas_.drawCircle(102, 178, 6 + frame % 4, accent);
    canvas_.drawCircle(102, 178, 12 + frame % 4, themePanelLight(active_theme_));
  } else {
    constexpr std::int16_t xs[]{54, 112, 306, 372};
    constexpr std::int16_t ys[]{138, 248, 172, 412};
    for (std::size_t index = 0; index < 4; ++index) {
      const auto radius = static_cast<std::int16_t>(1 + ((frame + index) % 3));
      canvas_.fillCircle(xs[index], ys[index], radius, accent);
    }
  }
  if (snapshot.state == PresentationState::Completed) {
    constexpr std::int16_t xs[]{48, 124, 330, 382};
    constexpr std::int16_t ys[]{126, 558, 184, 606};
    for (std::size_t index = 0; index < 4; ++index) {
      const auto radius = static_cast<std::int16_t>(2 + ((frame + index) % 2));
      canvas_.drawLine(xs[index] - radius, ys[index], xs[index] + radius, ys[index], kText);
      canvas_.drawLine(xs[index], ys[index] - radius, xs[index], ys[index] + radius, kText);
    }
  } else if (snapshot.state == PresentationState::Running) {
    const auto y = static_cast<std::int16_t>(116 + frame * 68);
    canvas_.drawLine(30, y, 42, y - 18, accent);
    canvas_.drawLine(374, 672 - y / 2, 386, 654 - y / 2, accent);
  } else if (snapshot.state == PresentationState::Blocked) {
    canvas_.drawCircle(378, 622, 7 + frame % 4, kRed);
  }
}

void Tab5Ui::pushThemeMotionRegions(const Snapshot& snapshot) {
  if (active_theme_ == DeskTheme::TidalSanctuary) {
    constexpr Rect regions[]{
        {34, 152, 18, 24},
        {88, 586, 18, 24},
        {356, 124, 18, 24},
        {382, 516, 18, 24},
        {88, 484, 244, 236},
    };
    for (const auto& region : regions) pushCanvasRegion(region);
  } else if (active_theme_ == DeskTheme::CrimsonTheater) {
    constexpr Rect regions[]{
        {22, 154, 20, 34},
        {74, 572, 20, 34},
        {352, 122, 20, 34},
        {388, 500, 20, 34},
        {320, 624, 20, 34},
        {166, 198, 17, 17},
    };
    for (const auto& region : regions) pushCanvasRegion(region);
  } else if (active_theme_ == DeskTheme::AbyssalHunt) {
    constexpr Rect regions[]{
        {15, 96, 18, 592},
        {61, 96, 18, 592},
        {341, 96, 18, 592},
        {381, 96, 18, 592},
        {319, 96, 18, 592},
        {84, 160, 36, 36},
    };
    for (const auto& region : regions) pushCanvasRegion(region);
  } else {
    constexpr Rect regions[]{
        {48, 132, 13, 13},
        {106, 242, 13, 13},
        {300, 166, 13, 13},
        {366, 406, 13, 13},
    };
    for (const auto& region : regions) pushCanvasRegion(region);
  }

  if (snapshot.state == PresentationState::Completed) {
    constexpr Rect regions[]{
        {40, 118, 16, 16},
        {116, 550, 16, 16},
        {322, 176, 16, 16},
        {374, 598, 16, 16},
    };
    for (const auto& region : regions) pushCanvasRegion(region);
  } else if (snapshot.state == PresentationState::Running) {
    pushCanvasRegion({24, 90, 28, 510});
    pushCanvasRegion({370, 350, 22, 272});
  } else if (snapshot.state == PresentationState::Blocked) {
    pushCanvasRegion({366, 610, 24, 24});
  }
}

void Tab5Ui::drawStandbyScene(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  canvas_.fillRect(
      kThemeSceneArea.x,
      kThemeSceneArea.y,
      kThemeSceneArea.width,
      kThemeSceneArea.height,
      themeBackground(active_theme_));
  for (std::int16_t y = kThemeSceneArea.y; y < kScreenHeight; y += 36) {
    canvas_.drawFastHLine(0, y, kThemeSceneArea.width, themePanel(active_theme_));
  }
  drawBundledPet(frameIndex(snapshot, now_ms));
  canvas_.setTextDatum(bottom_center);
  canvas_.setTextColor(kMuted, themeBackground(active_theme_));
  canvas_.setTextSize(1);
  canvas_.drawString("安静待机 · 轻触开始通话", 210, 690);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawWeatherCard(const WeatherSummary& weather) {
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  drawThemeCardFrame(kHomeWeatherCard);
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(kText, panel);
  canvas_.setTextSize(1);
  canvas_.drawString("天气", 464, 372);
  canvas_.drawFastHLine(464, 410, 272, border);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  if (!weather.enabled) {
    canvas_.setTextColor(accent, panel);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(2);
    canvas_.drawString("--°", 464, 424);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.drawCircle(642, 464, 25, panel_light);
    canvas_.drawCircle(670, 452, 35, panel_light);
    canvas_.drawCircle(702, 466, 23, panel_light);
    canvas_.drawFastHLine(618, 482, 108, panel_light);
    canvas_.drawLine(648, 494, 640, 508, accent);
    canvas_.drawLine(679, 494, 671, 508, accent);
    canvas_.drawLine(710, 494, 702, 508, accent);
    canvas_.setTextSize(1);
    canvas_.setTextColor(kText, panel);
    canvas_.drawString("尚未设置城市", 464, 518);
    canvas_.setTextColor(kMuted, panel);
    canvas_.drawString("在 Mac 端选择后显示逐时天气", 464, 548);
    for (std::int16_t index = 0; index < 4; ++index) {
      const auto x = static_cast<std::int16_t>(464 + index * 66);
      canvas_.fillRoundRect(x, 592, 60, 60, 10, panel_light);
      canvas_.setTextDatum(middle_center);
      canvas_.setTextColor(index == 0 ? accent : kMuted, panel_light);
      canvas_.drawCircle(x + 30, 610, 6, index == 0 ? accent : kMuted);
      canvas_.drawString("--", x + 30, 634);
    }
    canvas_.setTextDatum(top_left);
  } else if (!weather.available()) {
    canvas_.setTextColor(accent, panel);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(1);
    canvas_.drawString(weather.status == "loading" ? "同步中" : "暂不可用", 464, 430);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextColor(kMuted, panel);
    canvas_.setTextSize(1);
    drawWrapped(
        String(weather.error.empty() ? "正在从 Mac 获取天气" : weather.error.c_str()),
        464, 484, 264, 3, 30);
  } else {
    const auto location = String(
        weather.location_label.empty() ? "当前位置" : weather.location_label.c_str());
    canvas_.fillRoundRect(464, 418, 272, 34, 10, panel_light);
    canvas_.setTextColor(border, panel_light);
    canvas_.drawCircle(480, 431, 5, border);
    canvas_.fillCircle(480, 431, 2, border);
    canvas_.drawLine(477, 436, 480, 441, border);
    canvas_.drawLine(483, 436, 480, 441, border);
    canvas_.setTextColor(kText, panel_light);
    drawTruncated(location, 494, 426, 230);
    canvas_.setTextColor(accent, panel);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(2);
    canvas_.drawString(String(weather.temperature_c) + "°", 464, 462);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextSize(1);
    canvas_.fillRoundRect(584, 466, 152, 34, 17, panel_light);
    canvas_.setTextColor(accent, panel_light);
    if (weather.weather_code <= 3) {
      canvas_.drawCircle(601, 483, 5, accent);
      canvas_.drawFastHLine(592, 483, 4, accent);
      canvas_.drawFastHLine(606, 483, 4, accent);
      canvas_.drawFastVLine(601, 474, 4, accent);
      canvas_.drawFastVLine(601, 488, 4, accent);
    } else {
      canvas_.drawCircle(598, 483, 5, accent);
      canvas_.drawCircle(604, 480, 7, accent);
      canvas_.drawFastHLine(594, 488, 18, accent);
    }
    canvas_.setTextColor(kText, panel_light);
    drawTruncated(String(weather.condition.c_str()), 618, 474, 106);
    canvas_.setTextColor(kMuted, panel);
    canvas_.drawString(
        String(weather.minimum_c) + "° / " + String(weather.maximum_c) + "°",
        584, 510);
    canvas_.fillRoundRect(464, 536, 128, 34, 10, panel_light);
    canvas_.fillRoundRect(604, 536, 132, 34, 10, panel_light);
    canvas_.setTextColor(kText, panel_light);
    drawTruncated(
        "降水 " + String(weather.precipitation_available
            ? String(weather.precipitation_probability) + "%"
            : String("--")),
        476, 544, 104);
    const auto air_quality = String(
        weather.air_quality.empty() ? "--" : weather.air_quality.c_str());
    const auto air_color = air_quality == "优"
        ? kGreen
        : (air_quality == "良" ? accent : (air_quality == "--" ? kMuted : kOrange));
    canvas_.fillCircle(618, 553, 4, air_color);
    canvas_.setTextColor(kText, panel_light);
    drawTruncated("空气 " + air_quality, 628, 544, 96);
    const auto count = std::min<std::size_t>(weather.hourly.size(), 4);
    for (std::size_t index = 0; index < count; ++index) {
      const auto x = static_cast<std::int16_t>(464 + index * 66);
      canvas_.fillRoundRect(x, 584, 60, 68, 10, panel_light);
      canvas_.setTextDatum(top_center);
      canvas_.setTextColor(kMuted, panel_light);
      canvas_.drawString(String(weather.hourly[index].time.c_str()), x + 30, 592);
      canvas_.setTextColor(kText, panel_light);
      canvas_.drawString(String(weather.hourly[index].temperature_c) + "°", x + 30, 622);
    }
  }
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawQuoteCard(const QuoteSummary& quote) {
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  drawThemeCardFrame(kHomeQuoteCard);
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(kText, panel);
  canvas_.setTextSize(1);
  canvas_.drawString("今日一句", 800, 372);
  canvas_.drawFastHLine(800, 410, 126, border);
  const String tone = String(quote.tone.empty() ? "随时" : quote.tone.c_str());
  const auto tone_width = std::max<std::int16_t>(72, canvas_.textWidth(tone) + 28);
  canvas_.fillRoundRect(1224 - tone_width, 374, tone_width, 32, 16, panel_light);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(accent, panel_light);
  canvas_.drawString(tone, 1224 - tone_width / 2, 390);

  const bool available = quote.enabled && quote.status == "ready" && !quote.text.empty();
  canvas_.setTextDatum(top_left);
  if (!available) {
    drawFeatherIcon(842, 480);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextColor(kText, panel);
    canvas_.drawString(
        quote.enabled ? "正在准备今天的句子" : "句子将在这里安静出现",
        908, 446);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextColor(kMuted, panel);
    drawWrapped(
        quote.error.empty()
            ? "开启后，会随一天的四段主题缓慢轮换"
            : String(quote.error.c_str()),
        908, 490, 286, 2, 29);
    canvas_.setTextDatum(top_left);
    return;
  }

  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextSize(2);
  canvas_.setTextColor(border, panel);
  canvas_.drawString("“", 806, 432);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kText, panel);
  drawWrapped(formatQuoteForDisplay(quote.text), 864, 448, 338, 3, 43);

  canvas_.drawFastHLine(864, 590, 338, panel_light);
  canvas_.fillCircle(864, 616, 3, accent);
  canvas_.drawFastHLine(873, 616, 32, border);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextDatum(top_right);
  canvas_.setTextColor(kMuted, panel);
  drawTruncated(
      "—— " + String(quote.attribution.c_str()),
      1202, 604, 280);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawFocusPage(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  drawPageHeader("专注", "倒计时在设备本地持续显示");
  drawFocusCountdown(snapshot, now_ms);
  const auto& focus = snapshot.assistant.focus;
  if (focus.active()) {
    drawActionButton(
        kFocusPrimaryButton,
        focus.status == "paused" ? "继续" : "暂停",
        focus.status == "paused" ? kGreen : kBlue);
    drawActionButton(kFocusSecondaryButton, "跳过阶段");
    drawActionButton(kFocusTertiaryButton, "结束", kRed);
    canvas_.setTextColor(kMuted, kBackground);
    canvas_.setTextSize(1);
    canvas_.drawString(
        "今日 " + String(focus.minutes_today) + " 分钟 · " +
            String(focus.rounds_today) + " 轮",
        190,
        660);
    return;
  }

  const auto count = std::min<std::size_t>(
      snapshot.assistant.focus_presets.size(), 8);
  if (count == 0) {
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(kMuted, kBackground);
    canvas_.drawString("还没有专注预设，请先在 Mac 端设置", 640, 420);
    canvas_.setTextDatum(top_left);
  }
  for (std::size_t index = 0; index < count; ++index) {
    const auto& preset = snapshot.assistant.focus_presets[index];
    const Rect bounds{
        static_cast<std::int16_t>(170 + (index % 2) * 470),
        static_cast<std::int16_t>(330 + (index / 2) * 78),
        440,
        66};
    canvas_.fillRoundRect(
        bounds.x, bounds.y, bounds.width, bounds.height, 14, kPanel);
    canvas_.setTextDatum(middle_left);
    canvas_.setTextColor(kText, kPanel);
    canvas_.setTextSize(1);
    drawTruncated(String(preset.label.c_str()), bounds.x + 22, bounds.y + 18, 230);
    canvas_.setTextDatum(middle_right);
    canvas_.setTextColor(kMuted, kPanel);
    canvas_.drawString(
        String(preset.focus_minutes) + "+" + String(preset.rest_minutes) + " 分钟",
        bounds.x + bounds.width - 22,
        bounds.y + bounds.height / 2);
  }
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(kMuted, kBackground);
  canvas_.drawString(
      "今日 " + String(focus.minutes_today) + " 分钟 · " +
          String(focus.rounds_today) + " 轮",
      170,
      656);
}

void Tab5Ui::drawFocusCountdown(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  const auto& focus = snapshot.assistant.focus;
  const auto remaining = focusRemainingSeconds(snapshot, now_ms);
  rendered_focus_second_ = focus.active() ? remaining : UINT64_MAX;
  canvas_.fillRoundRect(
      kFocusCountdownArea.x,
      kFocusCountdownArea.y,
      kFocusCountdownArea.width,
      kFocusCountdownArea.height,
      20,
      kPanel);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(kMuted, kPanel);
  canvas_.setTextSize(1);
  String phase = "选择一个专注预设";
  if (focus.status == "focusing") phase = "专注中";
  else if (focus.status == "resting") phase = "休息中";
  else if (focus.status == "paused") phase = "已暂停";
  canvas_.drawString(phase, 640, 204);
  if (focus.active()) {
    char time_text[16]{};
    snprintf(
        time_text,
        sizeof(time_text),
        "%02llu:%02llu",
        static_cast<unsigned long long>(remaining / 60),
        static_cast<unsigned long long>(remaining % 60));
    canvas_.setTextColor(
        focus.status == "paused" ? kOrange : kText,
        kPanel);
    canvas_.setTextSize(3);
    canvas_.drawString(time_text, 640, 258);
  } else {
    canvas_.setTextColor(kText, kPanel);
    canvas_.setTextSize(2);
    canvas_.drawString("准备好就开始", 640, 260);
  }
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawRecordPage(
    const Snapshot& snapshot,
    const std::uint64_t) {
  drawPageHeader("速记", "说完后自动识别为便签或提醒");
  const auto recording = voice_recording_ && voice_mode_ == "assistant";
  drawActionButton(
      kRecordVoiceButton,
      recording ? "完成并识别" : "开始说话",
      recording ? kRed : kGreen);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(kMuted, kBackground);
  canvas_.setTextSize(1);
  canvas_.drawString(
      recording ? "正在听 · 轻点完成" : "例如：明天下午三点提醒我交报告",
      640,
      412);
  canvas_.setTextDatum(top_left);
  canvas_.fillRoundRect(250, 462, 780, 162, 18, kPanel);
  canvas_.setTextColor(kMuted, kPanel);
  canvas_.drawString(
      "待办提醒 " + String(snapshot.assistant.pending_reminder_count) + " 个",
      282,
      486);
  if (snapshot.assistant.next_reminder.present) {
    canvas_.setTextColor(kText, kPanel);
    canvas_.setTextSize(2);
    drawTruncated(
        String(snapshot.assistant.next_reminder.text.c_str()),
        282,
        530,
        560);
    canvas_.setTextSize(1);
    canvas_.setTextDatum(top_right);
    canvas_.setTextColor(kOrange, kPanel);
    canvas_.drawString(
        formatLocalTime(
            snapshot.assistant.next_reminder.due_at,
            snapshot.clock.utc_offset_minutes,
            true),
        998,
        544);
  } else {
    canvas_.setTextColor(kText, kPanel);
    canvas_.setTextSize(2);
    canvas_.drawString("暂无待触发提醒", 282, 538);
  }
  canvas_.setTextDatum(top_left);
  canvas_.setTextSize(1);
}

void Tab5Ui::drawScenesPage(const Snapshot& snapshot) {
  drawPageHeader("快捷场景", "只执行已在 Mac 端配置的白名单动作");
  const auto count = std::min<std::size_t>(snapshot.assistant.scenes.size(), 8);
  if (count == 0) {
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(kMuted, kBackground);
    canvas_.drawString("还没有可用场景，请先在 Mac 端设置", 640, 390);
    canvas_.setTextDatum(top_left);
    return;
  }
  for (std::size_t index = 0; index < count; ++index) {
    const auto& scene = snapshot.assistant.scenes[index];
    const Rect bounds{
        static_cast<std::int16_t>(170 + (index % 2) * 470),
        static_cast<std::int16_t>(176 + (index / 2) * 116),
        440,
        94};
    canvas_.fillRoundRect(
        bounds.x, bounds.y, bounds.width, bounds.height, 16, kPanel);
    canvas_.fillCircle(bounds.x + 52, bounds.y + 47, 22, kBlue);
    canvas_.setTextDatum(middle_left);
    canvas_.setTextColor(kText, kPanel);
    canvas_.setTextSize(2);
    drawTruncated(String(scene.label.c_str()), bounds.x + 92, bounds.y + 28, 310);
    canvas_.setTextDatum(top_left);
  }
}

void Tab5Ui::drawMorePage(const Snapshot& snapshot) {
  drawPageHeader("更多", "桌面信息与设备工具");
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);

  canvas_.drawFastVLine(640, 194, 406, border);
  for (const auto y : {242, 398, 554}) {
    canvas_.drawLine(634, y, 640, y - 8, border);
    canvas_.drawLine(640, y - 8, 646, y, border);
    canvas_.drawLine(646, y, 640, y + 8, border);
    canvas_.drawLine(640, y + 8, 634, y, border);
    canvas_.fillCircle(640, y, 2, accent);
  }

  const auto draw_icon = [this, panel_light, border](
      const std::int16_t cx,
      const std::int16_t cy,
      const std::uint8_t kind,
      const std::uint16_t color) {
    canvas_.fillCircle(cx, cy, 34, panel_light);
    canvas_.drawCircle(cx, cy, 34, border);
    canvas_.drawCircle(cx, cy, 27, color);
    switch (kind) {
      case 0:
        canvas_.drawFastVLine(cx + 8, cy - 17, 30, color);
        canvas_.drawLine(cx + 8, cy - 17, cx + 21, cy - 21, color);
        canvas_.fillCircle(cx, cy + 16, 8, color);
        canvas_.fillCircle(cx + 14, cy + 11, 7, color);
        break;
      case 1:
        canvas_.drawRoundRect(cx - 16, cy - 18, 32, 40, 4, color);
        canvas_.drawRoundRect(cx - 8, cy - 23, 16, 9, 3, color);
        canvas_.drawFastHLine(cx - 9, cy - 5, 18, color);
        canvas_.drawFastHLine(cx - 9, cy + 5, 18, color);
        break;
      case 2:
        canvas_.drawRoundRect(cx - 22, cy - 17, 44, 32, 4, color);
        canvas_.drawLine(cx - 13, cy, cx - 6, cy, color);
        canvas_.drawLine(cx - 6, cy, cx - 1, cy - 9, color);
        canvas_.drawLine(cx - 1, cy - 9, cx + 6, cy + 9, color);
        canvas_.drawLine(cx + 6, cy + 9, cx + 12, cy - 2, color);
        canvas_.drawFastHLine(cx - 9, cy + 22, 18, color);
        canvas_.drawFastVLine(cx, cy + 15, 7, color);
        break;
      case 3:
        canvas_.drawArc(cx, cy + 4, 20, 17, 205, 335, color);
        canvas_.drawFastVLine(cx - 20, cy - 1, 14, color);
        canvas_.drawFastVLine(cx + 20, cy - 1, 14, color);
        canvas_.drawFastHLine(cx - 20, cy + 13, 40, color);
        canvas_.fillCircle(cx, cy + 20, 4, color);
        break;
      case 4:
        canvas_.drawRoundRect(cx - 22, cy - 13, 44, 30, 4, color);
        canvas_.drawRoundRect(cx - 9, cy - 21, 18, 10, 3, color);
        canvas_.drawFastHLine(cx - 22, cy - 2, 44, color);
        canvas_.fillCircle(cx, cy - 2, 3, color);
        break;
      default:
        canvas_.drawRoundRect(cx - 23, cy - 15, 46, 32, 6, color);
        canvas_.drawRoundRect(cx - 9, cy - 21, 18, 8, 3, color);
        canvas_.drawCircle(cx, cy + 1, 10, color);
        canvas_.fillCircle(cx, cy + 1, 3, color);
        break;
    }
  };
  const auto draw_tool = [this, panel, panel_light, border, &draw_icon](
      const Rect& bounds,
      const String& title,
      const String& subtitle,
      const std::uint16_t color,
      const std::uint8_t icon) {
    drawThemeCardFrame(bounds);
    canvas_.fillRoundRect(bounds.x + 14, bounds.y + 18, 5, 96, 2, color);
    draw_icon(bounds.x + 62, bounds.y + bounds.height / 2, icon, color);
    canvas_.setTextDatum(top_left);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextColor(kText, panel);
    canvas_.setTextSize(1);
    drawTruncated(title, bounds.x + 112, bounds.y + 30, bounds.width - 168);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextSize(1);
    canvas_.fillCircle(bounds.x + 114, bounds.y + 88, 4, color);
    canvas_.setTextColor(kMuted, panel);
    drawTruncated(subtitle, bounds.x + 128, bounds.y + 78, bounds.width - 184);
    drawChevron({
        static_cast<std::int16_t>(bounds.x + bounds.width - 44),
        static_cast<std::int16_t>(bounds.y + 46),
        28,
        36}, true);
    canvas_.drawFastVLine(
        bounds.x + bounds.width - 64,
        bounds.y + 28,
        bounds.height - 56,
        panel_light);
    canvas_.setFont(&fonts::efontCN_16);
  };
  const auto& media = snapshot.assistant.media;
  String media_subtitle = "Mac 暂无播放";
  if (!media.title.empty()) media_subtitle = String(media.title.c_str());
  else if (media.status == "failed") media_subtitle = "读取播放状态失败";
  draw_tool(kMoreMusicButton, "音乐与歌词", media_subtitle, accent, 0);
  const auto clipboard_count = snapshot.assistant.clipboard.items.size();
  draw_tool(
      kMoreClipboardButton,
      "剪贴板中转站",
      snapshot.assistant.clipboard.sensitive_hidden
          ? "已自动隐藏敏感内容"
          : String(clipboard_count) +
              (snapshot.assistant.clipboard.source == "tiez"
                   ? " 条 TieZ 记录"
                   : " 条可复制内容"),
      kGreen,
      1);
  const auto& status = snapshot.assistant.mac_status;
  const auto status_text = status.cpu_percent >= 0 && status.memory_percent >= 0
      ? "CPU " + String(status.cpu_percent) + "% · 内存 " +
          String(status.memory_percent) + "%"
      : String("正在读取 Mac 状态");
  draw_tool(kMoreMacStatusButton, "Mac 状态面板", status_text, kBlue, 2);
  draw_tool(
      kMoreNotificationsButton,
      "通知摘要",
      String(snapshot.assistant.notifications.size()) + " 条最近事件",
      accent,
      3);
  String connection = "Codex ";
  connection += stateLabel(snapshot.state);
  if (!snapshot.bridge_connected) {
    if (snapshot.telemetry.transport == TransportKind::Usb) {
      connection = "USB 在线 · Codex 重连中";
    } else if (snapshot.telemetry.transport == TransportKind::Wifi) {
      connection = "Wi-Fi 在线 · Codex 重连中";
    } else {
      connection = "Codex 正在重连";
    }
  }
  draw_tool(kMoreWorkButton, "工作状态", connection, kGreen, 4);
  draw_tool(
      kMoreCameraButton,
      camera_busy_ ? "照片发送中" : "拍照",
      "加密发送到 Mac 后处理",
      camera_busy_ ? kOrange : kBlue,
      5);
}

void Tab5Ui::drawMusicPage(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  drawThemeScene(snapshot, now_ms);
  const auto background = themeBackground(active_theme_);
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  canvas_.fillRect(420, 72, 860, 648, background);

  drawActionButton(kBackButton, "返回", panel_light);
  const auto& media = snapshot.assistant.media;
  const Rect track_card{444, 92, 812, 174};
  const Rect lyric_card{444, 282, 812, 280};
  drawThemeCardFrame(track_card);
  drawThemeCardFrame(lyric_card);

  canvas_.setTextDatum(top_left);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextColor(border, panel);
  canvas_.drawString("正在播放", 476, 112);
  canvas_.drawFastHLine(556, 124, 480, border);

  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextColor(kText, panel);
  canvas_.setTextSize(2);
  drawTruncated(
      media.title.empty() ? "Mac 暂无播放" : String(media.title.c_str()),
      476,
      142,
      610);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, panel);
  String byline;
  if (!media.artist.empty()) byline = String(media.artist.c_str());
  if (!media.album.empty()) {
    if (!byline.isEmpty()) byline += " · ";
    byline += String(media.album.c_str());
  }
  drawTruncated(
      byline.isEmpty() ? "打开 Mac 上的音乐应用即可同步" : byline,
      478,
      194,
      610);
  String state = "未播放";
  if (media.status == "playing") state = "播放中";
  else if (media.status == "paused") state = "已暂停";
  else if (media.status == "failed") state = "读取失败";
  const auto state_color = media.status == "playing" ? accent : kOrange;
  canvas_.fillRoundRect(1110, 112, 112, 36, 18, panel_light);
  canvas_.fillCircle(1128, 130, 4, state_color);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(state_color, panel_light);
  canvas_.drawString(state, 1170, 130);
  canvas_.setTextDatum(top_left);
  const auto progress = media.duration_ms == 0
      ? 0
      : static_cast<std::uint16_t>(
            std::min<std::uint64_t>(1'000, media.position_ms * 1'000ULL / media.duration_ms));
  canvas_.fillRoundRect(476, 236, 628, 6, 3, panel_light);
  canvas_.fillRoundRect(476, 236, 628 * progress / 1'000, 6, 3, accent);
  canvas_.fillCircle(476 + 628 * progress / 1'000, 239, 6, accent);
  canvas_.setTextDatum(top_right);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString(
      formatMediaTime(media.position_ms) + " / " + formatMediaTime(media.duration_ms),
      1222,
      228);
  canvas_.setTextDatum(top_left);

  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextColor(border, panel);
  canvas_.drawString("同步歌词", 476, 302);
  canvas_.drawFastHLine(566, 314, 656, border);
  if (media.lyric_lines.empty()) {
    String message = "等待播放后匹配歌词";
    if (media.lyrics_status == "instrumental") message = "这是一首纯音乐";
    else if (media.lyrics_status == "not-found") message = "暂未匹配到歌词";
    else if (media.lyrics_status == "failed") message = "歌词服务暂时不可用";
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(kMuted, panel);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(2);
    canvas_.drawString(message, 850, 430);
  } else {
    const auto count = std::min<std::size_t>(media.lyric_lines.size(), 5);
    std::size_t active = 0;
    for (std::size_t index = 0; index < count; ++index) {
      if (media.lyric_lines[index].active) active = index;
    }
    if (active > 0) {
      canvas_.setFont(&fonts::efontCN_16);
      canvas_.setTextSize(1);
      canvas_.setTextDatum(top_center);
      canvas_.setTextColor(kMuted, panel);
      drawTruncated(
          String(media.lyric_lines[active - 1].text.c_str()),
          850,
          342,
          668);
    }
    canvas_.fillRoundRect(472, 378, 756, 92, 20, panel_light);
    canvas_.drawRoundRect(472, 378, 756, 92, 20, border);
    canvas_.fillCircle(494, 424, 5, accent);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(1);
    canvas_.setTextDatum(top_center);
    canvas_.setTextColor(kText, panel_light);
    const String active_text(media.lyric_lines[active].text.c_str());
    constexpr std::int16_t active_width = 670;
    constexpr std::int16_t active_line_height = 36;
    constexpr std::int16_t active_glyph_height = 24;
    std::uint8_t active_line_count = 1;
    String measured_line;
    for (std::size_t index = 0; index < active_text.length() && active_line_count < 2;) {
      const auto bytes = std::min(
          utf8CharacterLength(active_text[index]),
          active_text.length() - index);
      const auto character = active_text.substring(index, index + bytes);
      index += bytes;
      const auto candidate = measured_line + character;
      if (character == "\n" ||
          (!measured_line.isEmpty() && canvas_.textWidth(candidate) > active_width)) {
        ++active_line_count;
        measured_line = character == "\n" ? "" : character;
      } else {
        measured_line = candidate;
      }
    }
    const auto active_text_height = active_glyph_height +
        (active_line_count - 1) * active_line_height;
    const auto active_y = 378 + (92 - active_text_height) / 2;
    drawWrapped(
        active_text,
        850,
        active_y,
        active_width,
        2,
        active_line_height);
    if (active + 1 < count) {
      canvas_.setFont(&fonts::efontCN_16);
      canvas_.setTextSize(1);
      canvas_.setTextDatum(top_center);
      canvas_.setTextColor(kMuted, panel);
      drawTruncated(
          String(media.lyric_lines[active + 1].text.c_str()),
          850,
          500,
          668);
    }
  }
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
  const auto draw_control = [this, panel, panel_light, border, accent](
      const Rect& bounds,
      const String& label,
      const bool primary = false) {
    const auto fill = primary ? accent : panel_light;
    canvas_.fillRoundRect(bounds.x, bounds.y, bounds.width, bounds.height, 20, fill);
    canvas_.drawRoundRect(bounds.x, bounds.y, bounds.width, bounds.height, 20, border);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextSize(1);
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(primary ? panel : kText, fill);
    canvas_.drawString(
        label,
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2);
  };
  draw_control(kMediaPreviousButton, "上一首");
  draw_control(
      kMediaPlayButton,
      media.status == "playing" ? "暂停" : "播放",
      true);
  draw_control(kMediaNextButton, "下一首");
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawClipboardPage(const Snapshot& snapshot) {
  const auto& clipboard = snapshot.assistant.clipboard;
  drawPageHeader(
      "剪贴板中转站",
      clipboard.source == "tiez"
          ? "TieZ 最近 10 条 · 文本与图片 · 点击复制回 Mac"
          : "系统剪贴板临时中转 · 点击复制回 Mac");
  drawClipboardViewport(snapshot, true);
}

void Tab5Ui::drawClipboardViewport(
    const Snapshot& snapshot,
    const bool draw_footer) {
  const auto& clipboard = snapshot.assistant.clipboard;
  const auto background = themeBackground(active_theme_);
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  const auto count = std::min<std::size_t>(clipboard.items.size(), 10);
  const auto maximum_scroll = std::max<std::int32_t>(
      0,
      static_cast<std::int32_t>(count) * kClipboardRowStride -
          kClipboardListArea.height);
  clipboard_scroll_pixels_ = static_cast<std::int16_t>(
      std::min<std::int32_t>(clipboard_scroll_pixels_, maximum_scroll));
  canvas_.fillRect(
      kClipboardViewportLeft.x,
      kClipboardViewportLeft.y,
      kClipboardViewportLeft.width + kClipboardViewportRight.width,
      kClipboardViewportLeft.height,
      background);
  if (count == 0) {
    const Rect empty{210, 246, 860, 230};
    drawThemeCardFrame(empty);
    canvas_.drawCircle(640, 324, 34, border);
    canvas_.drawRoundRect(625, 307, 30, 38, 4, accent);
    canvas_.drawRoundRect(632, 302, 16, 9, 3, accent);
    canvas_.setTextDatum(middle_center);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextColor(kText, panel);
    canvas_.setTextSize(1);
    canvas_.drawString(
        clipboard.status == "failed" ? "暂时无法读取 Mac 剪贴板" : "复制文字或图片后会出现在这里",
        640,
        390);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextColor(kMuted, panel);
    canvas_.drawString("内容只在当前运行期间保留", 640, 430);
    canvas_.setTextSize(1);
    canvas_.setTextDatum(top_left);
  }
  const auto first_index = static_cast<std::size_t>(
      clipboard_scroll_pixels_ / kClipboardRowStride);
  const auto pixel_offset = clipboard_scroll_pixels_ % kClipboardRowStride;
  const auto end = std::min<std::size_t>(count, first_index + 5);
  canvas_.setClipRect(
      kClipboardListArea.x,
      kClipboardListArea.y,
      kClipboardListArea.width,
      kClipboardListArea.height);
  for (std::size_t index = first_index; index < end; ++index) {
    const auto& item = clipboard.items[index];
    const auto row = static_cast<std::int16_t>(index - first_index);
    const Rect bounds{
        160,
        static_cast<std::int16_t>(
            kClipboardListArea.y + row * kClipboardRowStride - pixel_offset),
        960,
        100};
    drawThemeCardFrame(bounds);
    String kind = "文本";
    auto kind_color = accent;
    if (item.kind == "link") {
      kind = "链接";
      kind_color = kBlue;
    } else if (item.kind == "code") {
      kind = "代码";
      kind_color = kGreen;
    } else if (item.kind == "image") {
      kind = "图片";
      kind_color = kOrange;
    }
    canvas_.fillRoundRect(bounds.x + 12, bounds.y + 14, 5, 72, 2, kind_color);
    if (item.kind == "image") {
      canvas_.fillRoundRect(bounds.x + 28, bounds.y + 14, 176, 72, 10, panel_light);
      const ClipboardThumbnail* thumbnail = nullptr;
      for (std::size_t cache_index = 0;
           cache_index < clipboard_thumbnail_count_;
           ++cache_index) {
        if (clipboard_thumbnails_[cache_index].clipboard_id == item.id.c_str()) {
          thumbnail = &clipboard_thumbnails_[cache_index];
          break;
        }
      }
      if (thumbnail != nullptr && !thumbnail->jpeg.empty()) {
        canvas_.drawJpg(
            thumbnail->jpeg.data(),
            thumbnail->jpeg.size(),
            bounds.x + 28,
            bounds.y + 14,
            176,
            72);
      } else {
        canvas_.drawRoundRect(bounds.x + 84, bounds.y + 31, 58, 38, 6, kind_color);
        canvas_.fillCircle(bounds.x + 128, bounds.y + 42, 5, kind_color);
        canvas_.drawLine(
            bounds.x + 90, bounds.y + 64,
            bounds.x + 108, bounds.y + 48,
            kind_color);
        canvas_.drawLine(
            bounds.x + 108, bounds.y + 48,
            bounds.x + 136, bounds.y + 66,
            kind_color);
      }
      canvas_.setFont(&fonts::efontCN_24);
      canvas_.setTextSize(1);
      canvas_.setTextColor(kText, panel);
      canvas_.drawString("图片", bounds.x + 226, bounds.y + 19);
      canvas_.setFont(&fonts::efontCN_16);
      canvas_.setTextColor(kMuted, panel);
      canvas_.drawString("来自 TieZ · 点击复制", bounds.x + 226, bounds.y + 57);
    } else {
      canvas_.fillCircle(bounds.x + 56, bounds.y + 50, 28, panel_light);
      canvas_.drawCircle(bounds.x + 56, bounds.y + 50, 28, kind_color);
      canvas_.setFont(&fonts::efontCN_16);
      canvas_.setTextDatum(middle_center);
      canvas_.setTextColor(kind_color, panel_light);
      canvas_.drawString(kind, bounds.x + 56, bounds.y + 50);
      canvas_.setFont(&fonts::efontCN_24);
      canvas_.setTextDatum(top_left);
      canvas_.setTextColor(kText, panel);
      drawWrapped(
          String(item.preview.c_str()),
          bounds.x + 104,
          bounds.y + 15,
          650,
          2,
          34);
    }
    canvas_.drawFastVLine(bounds.x + 790, bounds.y + 20, 60, panel_light);
    canvas_.drawRoundRect(bounds.x + 824, bounds.y + 30, 22, 22, 3, kind_color);
    canvas_.drawRoundRect(bounds.x + 832, bounds.y + 38, 22, 22, 3, kind_color);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(kind_color, panel);
    canvas_.drawString("复制", bounds.x + 904, bounds.y + 50);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextDatum(top_left);
  }
  canvas_.clearClipRect();
  if (maximum_scroll > 0) {
    const auto thumb_height = std::max<std::int16_t>(
        56,
        kClipboardListArea.height * kClipboardListArea.height /
            (count * kClipboardRowStride));
    const auto travel = kClipboardListArea.height - thumb_height;
    const auto thumb_y = kClipboardListArea.y +
        travel * clipboard_scroll_pixels_ /
            std::max<std::int32_t>(maximum_scroll, 1);
    canvas_.fillRoundRect(1134, kClipboardListArea.y, 7, kClipboardListArea.height, 3, panel_light);
    canvas_.fillRoundRect(1134, thumb_y, 7, thumb_height, 3, accent);
  }
  if (!draw_footer) return;
  canvas_.setFont(&fonts::efontCN_16);
  if (clipboard.sensitive_hidden) {
    canvas_.fillRoundRect(300, 632, 680, 42, 12, panel_light);
    canvas_.drawRoundRect(300, 632, 680, 42, 12, border);
    canvas_.drawRoundRect(472, 642, 18, 20, 4, accent);
    canvas_.drawArc(481, 643, 8, 6, 180, 360, accent);
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(accent, panel_light);
    canvas_.drawString("敏感内容已自动隐藏", 650, 653);
    canvas_.setTextDatum(top_left);
  } else if (count > 0) {
    canvas_.setTextDatum(middle_center);
    canvas_.setTextColor(kMuted, background);
    canvas_.drawString(
        maximum_scroll > 0
            ? "滚轮或拖动查看更多 · 仅显示通过安全检查的内容"
            : "仅显示通过安全检查的内容",
        640,
        654);
    canvas_.setTextDatum(top_left);
  }
}

void Tab5Ui::pushClipboardViewport() {
  pushCanvasRegion(kClipboardViewportLeft);
  pushCanvasRegion(kClipboardViewportRight);
}

void Tab5Ui::drawMacStatusPage(const Snapshot& snapshot) {
  drawPageHeader("Mac 状态面板", "性能、存储与连接概览");
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  const auto& status = snapshot.assistant.mac_status;
  const auto percent_text = [](const std::int16_t value) {
    return value < 0 ? String("--") : String(value) + "%";
  };
  const auto draw_metric = [this](
      const Rect& bounds,
      const String& label,
      const String& value,
      const String& detail,
      const std::int16_t percent,
      const std::uint16_t color) {
    const auto panel = themePanel(active_theme_);
    const auto panel_light = themePanelLight(active_theme_);
    const auto border = themeBorder(active_theme_);
    drawThemeCardFrame(bounds);
    canvas_.fillRoundRect(bounds.x + 14, bounds.y + 16, 5, 138, 2, color);
    canvas_.fillCircle(bounds.x + 68, bounds.y + 84, 36, panel_light);
    canvas_.drawCircle(bounds.x + 68, bounds.y + 84, 36, color);
    canvas_.setTextDatum(top_left);
    canvas_.setTextColor(color, panel_light);
    canvas_.setTextSize(1);
    canvas_.setTextDatum(middle_center);
    canvas_.drawString(label, bounds.x + 68, bounds.y + 84);
    canvas_.setTextDatum(top_left);
    canvas_.setTextColor(kMuted, panel);
    canvas_.drawString(label, bounds.x + 126, bounds.y + 24);
    canvas_.setTextColor(kText, panel);
    canvas_.setTextSize(3);
    canvas_.drawString(value, bounds.x + 126, bounds.y + 54);
    canvas_.setTextSize(1);
    canvas_.setTextColor(kMuted, panel);
    drawTruncated(detail, bounds.x + 128, bounds.y + 126, bounds.width - 154);
    canvas_.drawRoundRect(bounds.x + 286, bounds.y + 92, 136, 8, 4, border);
    if (percent >= 0) {
      const auto bounded = std::clamp<std::int16_t>(percent, 0, 100);
      canvas_.fillRoundRect(
          bounds.x + 288,
          bounds.y + 94,
          132 * bounded / 100,
          4,
          2,
          bounded >= 90 ? kRed : color);
    }
  };
  const Rect cpu{170, 184, 460, 170};
  const Rect memory{650, 184, 460, 170};
  const Rect disk{170, 374, 460, 170};
  const Rect battery{650, 374, 460, 170};
  draw_metric(
      cpu,
      "CPU",
      percent_text(status.cpu_percent),
      "当前总体占用",
      status.cpu_percent,
      kBlue);
  draw_metric(
      memory,
      "内存",
      percent_text(status.memory_percent),
      status.memory_total_bytes == 0
          ? "容量暂不可用"
          : compactBytes(status.memory_used_bytes) + " / " + compactBytes(status.memory_total_bytes),
      status.memory_percent,
      accent);
  draw_metric(
      disk,
      "磁盘",
      percent_text(status.disk_percent),
      status.disk_free_bytes == 0 ? "剩余容量暂不可用" : "剩余 " + compactBytes(status.disk_free_bytes),
      status.disk_percent,
      kOrange);
  draw_metric(
      battery,
      "电池",
      percent_text(status.battery_percent),
      status.charging_available
          ? (status.charging ? "正在充电" : "使用电池")
          : "电池状态暂不可用",
      status.battery_percent,
      kGreen);
  const Rect network{170, 566, 940, 106};
  drawThemeCardFrame(network);
  canvas_.fillCircle(218, 619, 25, panel_light);
  canvas_.drawCircle(218, 619, 25, kBlue);
  canvas_.drawFastVLine(218, 603, 32, kBlue);
  canvas_.drawFastHLine(202, 619, 32, kBlue);
  canvas_.fillCircle(202, 619, 4, kBlue);
  canvas_.fillCircle(218, 603, 4, kBlue);
  canvas_.fillCircle(234, 619, 4, kBlue);
  canvas_.drawFastVLine(640, 586, 66, border);
  canvas_.setTextColor(kMuted, panel);
  canvas_.setTextSize(1);
  canvas_.drawString("局域网", 258, 588);
  canvas_.setTextColor(kText, panel);
  canvas_.setTextSize(2);
  canvas_.drawString(
      status.ip_address.empty() ? "未取得局域网地址" : String(status.ip_address.c_str()),
      258,
      620);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, panel);
  const auto hours = status.uptime_seconds / 3'600ULL;
  const auto days = hours / 24ULL;
  const auto uptime = status.uptime_seconds == 0
      ? String("运行时长 --")
      : days > 0
          ? "已运行 " + String(static_cast<unsigned long long>(days)) + " 天 " +
              String(static_cast<unsigned long long>(hours % 24ULL)) + " 小时"
          : "已运行 " + String(static_cast<unsigned long long>(hours)) + " 小时";
  canvas_.drawString("运行时长", 692, 588);
  canvas_.setTextColor(kText, panel);
  canvas_.setTextSize(2);
  canvas_.drawString(uptime, 692, 620);
  canvas_.setTextDatum(top_left);
  canvas_.setTextSize(1);
}

void Tab5Ui::drawNotificationsPage(const Snapshot& snapshot) {
  drawPageHeader("通知摘要", "最近的桌面事件 · 不读取系统通知");
  const auto background = themeBackground(active_theme_);
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  const auto count = std::min<std::size_t>(snapshot.assistant.notifications.size(), 5);
  if (count == 0) {
    const Rect empty{230, 250, 820, 220};
    drawThemeCardFrame(empty);
    canvas_.drawFastVLine(640, 292, 54, border);
    canvas_.fillCircle(640, 292, 7, accent);
    canvas_.drawCircle(640, 346, 22, accent);
    canvas_.fillCircle(640, 346, 5, accent);
    canvas_.setTextDatum(middle_center);
    canvas_.setFont(&fonts::efontCN_24);
    canvas_.setTextColor(kText, panel);
    canvas_.setTextSize(1);
    canvas_.drawString("还没有新的桌面事件", 640, 402);
    canvas_.setFont(&fonts::efontCN_16);
    canvas_.setTextColor(kMuted, panel);
    canvas_.drawString("完成、提醒与日程会按时间出现在这里", 640, 442);
    canvas_.setTextSize(1);
    canvas_.setTextDatum(top_left);
    return;
  }
  canvas_.drawFastVLine(190, 190, 450, border);
  for (std::size_t index = 0; index < count; ++index) {
    const auto& notification = snapshot.assistant.notifications[index];
    const Rect bounds{
        222,
        static_cast<std::int16_t>(176 + index * 98),
        888,
        84};
    const auto important =
        notification.type == "codex.needs-input" ||
        notification.type == "codex.blocked" ||
        notification.type == "reminder.due";
    const auto row_background = important ? panel_light : panel;
    canvas_.fillRoundRect(
        bounds.x, bounds.y, bounds.width, bounds.height, 14, row_background);
    canvas_.drawRoundRect(
        bounds.x, bounds.y, bounds.width, bounds.height, 14,
        important ? accent : border);
    String kind = "桌面事件";
    auto kind_color = accent;
    if (notification.type == "codex.completed") {
      kind = "Codex 完成";
      kind_color = kGreen;
    } else if (notification.type == "codex.needs-input") {
      kind = "需要处理";
      kind_color = kOrange;
    } else if (notification.type == "codex.blocked") {
      kind = "执行受阻";
      kind_color = kRed;
    } else if (notification.type == "reminder.due") {
      kind = "提醒";
      kind_color = accent;
    } else if (notification.type == "calendar.upcoming") {
      kind = "日程";
      kind_color = kBlue;
    }
    const auto node_y = static_cast<std::int16_t>(bounds.y + bounds.height / 2);
    canvas_.fillCircle(190, node_y, 17, background);
    canvas_.drawCircle(190, node_y, 17, kind_color);
    canvas_.drawCircle(190, node_y, 11, border);
    canvas_.fillCircle(190, node_y, 4, kind_color);
    canvas_.drawFastHLine(207, node_y, 15, kind_color);
    canvas_.fillRoundRect(bounds.x + 12, bounds.y + 12, 4, 60, 2, kind_color);
    canvas_.setTextDatum(top_left);
    canvas_.setTextColor(kind_color, row_background);
    canvas_.setTextSize(1);
    canvas_.drawString(kind, bounds.x + 30, bounds.y + 12);
    canvas_.setTextColor(kText, row_background);
    drawTruncated(
        String(notification.title.c_str()),
        bounds.x + 154,
        bounds.y + 12,
        520);
    canvas_.setTextColor(kMuted, row_background);
    drawTruncated(
        String(notification.detail.c_str()),
        bounds.x + 30,
        bounds.y + 48,
        680);
    canvas_.setTextDatum(top_right);
    canvas_.setTextColor(kind_color, row_background);
    canvas_.drawString(
        formatLocalTime(
            notification.occurred_at,
            snapshot.clock.utc_offset_minutes),
        bounds.x + bounds.width - 24,
        bounds.y + 14);
    canvas_.setTextDatum(top_left);
  }
}

void Tab5Ui::drawWorkStatusPage(const Snapshot& snapshot) {
  drawPageHeader("工作状态", "Codex 任务、额度与连接");
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  const Rect status_card{170, 184, 940, 112};
  drawThemeCardFrame(status_card);
  const auto state_color = stateColor(snapshot.state);
  canvas_.fillCircle(226, 240, 30, panel_light);
  canvas_.drawCircle(226, 240, 30, state_color);
  canvas_.drawLine(208, 240, 216, 240, state_color);
  canvas_.drawLine(216, 240, 222, 229, state_color);
  canvas_.drawLine(222, 229, 230, 251, state_color);
  canvas_.drawLine(230, 251, 237, 237, state_color);
  canvas_.drawFastHLine(237, 237, 10, state_color);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("当前状态", 278, 208);
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextColor(state_color, panel);
  canvas_.setTextSize(1);
  canvas_.drawString(stateLabel(snapshot.state), 278, 242);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.drawFastVLine(690, 206, 68, border);
  String transport = "设备在线";
  if (snapshot.telemetry.transport == TransportKind::Usb) transport = "USB 在线";
  else if (snapshot.telemetry.transport == TransportKind::Wifi) transport = "Wi-Fi 在线";
  else if (snapshot.telemetry.transport == TransportKind::Ble) transport = "蓝牙在线";
  else transport = "设备离线";
  const auto physically_online = snapshot.telemetry.transport != TransportKind::Offline;
  transport += snapshot.bridge_connected
      ? " · Codex 已连接"
      : (physically_online ? " · Codex 重连中" : "");
  const auto connection_color = !physically_online
      ? kRed
      : (snapshot.bridge_connected ? kGreen : kOrange);
  canvas_.fillCircle(734, 240, 22, panel_light);
  canvas_.drawCircle(734, 240, 22, connection_color);
  canvas_.fillCircle(734, 240, 5, connection_color);
  canvas_.drawFastHLine(739, 240, 12, connection_color);
  canvas_.setTextColor(connection_color, panel);
  canvas_.setTextSize(1);
  drawTruncated(transport, 774, 230, 302);

  const Rect quota_card{170, 320, 460, 260};
  const Rect token_card{650, 320, 460, 260};
  drawThemeCardFrame(quota_card);
  drawThemeCardFrame(token_card);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("本周额度", 204, 346);
  const auto used = snapshot.quota.available ? snapshot.quota.used_percent : 0;
  const auto remaining = static_cast<std::uint8_t>(100 - used);
  canvas_.setTextColor(snapshot.quota.available ? accent : kMuted, panel);
  canvas_.setTextSize(3);
  canvas_.drawString(
      snapshot.quota.available ? String(remaining) + "%" : "--",
      204,
      390);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("剩余", 206, 474);
  canvas_.drawRoundRect(204, 524, 388, 10, 5, border);
  if (snapshot.quota.available) {
    canvas_.fillRoundRect(
        206,
        526,
        384 * remaining / 100,
        6,
        3,
        remaining <= 10 ? kRed : accent);
  }
  canvas_.setTextDatum(top_right);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString(snapshot.quota.available ? "100%" : "--", 592, 548);
  canvas_.setTextDatum(top_left);

  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("Token", 684, 346);
  canvas_.setTextColor(kBlue, panel);
  canvas_.setTextSize(3);
  canvas_.drawString(compactNumber(snapshot.tokens.total), 684, 390);
  canvas_.setTextSize(1);
  canvas_.drawFastHLine(684, 474, 392, border);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("今日", 684, 496);
  canvas_.drawString("累计", 890, 496);
  canvas_.setTextColor(kText, panel);
  canvas_.drawString(
      snapshot.account_tokens.today_available
          ? compactNumber(snapshot.account_tokens.today)
          : "--",
      684,
      530);
  canvas_.drawString(
      compactNumber(snapshot.account_tokens.lifetime),
      890,
      530);

  const Rect task_card{170, 604, 940, 72};
  drawThemeCardFrame(task_card);
  canvas_.fillCircle(208, 640, 18, panel_light);
  canvas_.drawCircle(208, 640, 18, kBlue);
  canvas_.drawRoundRect(201, 630, 14, 20, 2, kBlue);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("当前任务", 244, 618);
  canvas_.setTextColor(kText, panel);
  drawTruncated(
      snapshot.task_title.empty()
          ? "暂无活动任务"
          : String(snapshot.task_title.c_str()),
      244,
      646,
      650);
  canvas_.setTextDatum(top_right);
  canvas_.setTextColor(state_color, panel);
  canvas_.drawString(shortStateLabel(snapshot.state), 1076, 632);
  canvas_.setTextDatum(top_left);
  canvas_.setFont(&fonts::efontCN_16);
}

void Tab5Ui::drawAssistantEvent(const AssistantEvent& event) {
  canvas_.fillRoundRect(
      kEventCard.x, kEventCard.y, kEventCard.width, kEventCard.height, 22, kPanel);
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(kOrange, kPanel);
  canvas_.setTextSize(1);
  String kind = "桌面提醒";
  if (event.type == "reminder.due") kind = "提醒到点";
  else if (event.type == "focus.completed" || event.type == "focus.rest-completed") {
    kind = event.type == "focus.completed" ? "专注完成" : "休息结束";
  } else if (event.type == "calendar.upcoming") kind = "日程将开始";
  else if (event.type == "scene.failed") kind = "场景执行失败";
  else if (event.type == "codex.needs-input") kind = "Codex 需要处理";
  else if (event.type == "codex.completed") kind = "Codex 已完成";
  else if (event.type == "codex.blocked") kind = "Codex 遇到问题";
  canvas_.drawString(kind, 92, 142);
  canvas_.setTextColor(kText, kPanel);
  canvas_.setTextSize(3);
  drawTruncated(String(event.title.c_str()), 92, 202, 1096);
  canvas_.setTextSize(2);
  canvas_.setTextColor(kMuted, kPanel);
  drawWrapped(String(event.detail.c_str()), 92, 294, 1088, 4, 46);

  const auto count = std::max<std::size_t>(
      1, std::min<std::size_t>(event.actions.size(), 4));
  const auto gap = 16;
  const auto width = static_cast<std::int16_t>(
      (kEventCard.width - 80 - gap * (count - 1)) / count);
  for (std::size_t index = 0; index < count; ++index) {
    const auto action = index < event.actions.size()
        ? event.actions[index]
        : std::string("dismiss");
    String label = "知道了";
    if (action == "complete") label = "完成";
    else if (action == "snooze-10") label = "10 分钟后";
    else if (action == "snooze-60") label = "1 小时后";
    else if (action == "start-focus") label = "开始专注";
    else if (action == "open-mac") label = "去 Mac 查看";
    const Rect bounds{
        static_cast<std::int16_t>(kEventCard.x + 40 + index * (width + gap)),
        548,
        width,
        92};
    drawActionButton(bounds, label, index == 0 ? kGreen : kPanelLight);
  }
}

void Tab5Ui::drawPageHeader(const String& title, const String& subtitle) {
  const auto themed_page =
      page_ == UiPage::More || page_ == UiPage::Clipboard ||
      page_ == UiPage::MacStatus || page_ == UiPage::Notifications ||
      page_ == UiPage::WorkStatus;
  const auto background = themed_page
      ? themeBackground(active_theme_)
      : kBackground;
  const auto panel = themed_page
      ? themePanel(active_theme_)
      : kPanelLight;
  const auto border = themed_page
      ? themeBorder(active_theme_)
      : kMuted;
  const auto accent = themed_page
      ? themeAccent(active_theme_)
      : kBlue;
  drawActionButton(kBackButton, "返回", panel);
  if (themed_page) {
    canvas_.drawRoundRect(
        kBackButton.x, kBackButton.y,
        kBackButton.width, kBackButton.height, 18, border);
    canvas_.fillCircle(158, 112, 3, accent);
    canvas_.drawFastHLine(166, 112, 20, border);
  }
  canvas_.setTextDatum(top_left);
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextColor(kText, background);
  canvas_.setTextSize(2);
  canvas_.drawString(title, 198, 92);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, background);
  if (!subtitle.isEmpty()) canvas_.drawString(subtitle, 200, 146);
  if (themed_page) {
    const auto line_x = static_cast<std::int16_t>(
        std::min<std::int32_t>(1080, 220 + canvas_.textWidth(subtitle)));
    canvas_.drawFastHLine(line_x, 160, 1216 - line_x, border);
    canvas_.fillCircle(1218, 160, 3, accent);
  }
  canvas_.setFont(&fonts::efontCN_16);
}

void Tab5Ui::drawActionButton(
    const Rect& bounds,
    const String& label,
    const std::uint16_t color) {
  const auto background = color == 0 ? kPanelLight : color;
  canvas_.fillRoundRect(
      bounds.x, bounds.y, bounds.width, bounds.height, 18, background);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(
      background == kGreen ? kBackground : kText,
      background);
  canvas_.setTextSize(bounds.height >= 100 ? 2 : 1);
  canvas_.drawString(
      label,
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawConversation(
    const Snapshot& snapshot,
    const String& connection_detail) {
  canvas_.fillRoundRect(
      kConversationArea.x,
      kConversationArea.y,
      kConversationArea.width,
      kConversationArea.height,
      20,
      kPanel);
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(kText, kPanel);
  canvas_.setTextSize(2);
  canvas_.drawString(phone_call_active_ ? "正在通话" : "和大肥鱼聊聊", 500, 126);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, kPanel);
  canvas_.drawString(
      phone_call_active_
          ? "你说完后，她会自动回答并继续听。"
          : "点“呼叫”，就像打电话一样慢慢聊。",
      502,
      176);

  canvas_.fillRoundRect(500, 224, 716, 232, 16, kPanelLight);
  String message = connection_detail;
  const auto has_heard_text =
      snapshot.companion.mode == "chat" && !snapshot.companion.prompt.empty();
  const auto has_reply =
      snapshot.companion.mode == "chat" && !snapshot.companion.reply.empty();
  if (phone_call_active_ && voice_recording_ && voice_mode_ == "phone") {
    message = "我在听，你慢慢说。";
  } else if (phone_call_active_ && message == "正在识别") {
    message = "……";
  } else if (has_reply) {
    message = String(snapshot.companion.reply.c_str());
  } else if (!phone_call_active_ && message.isEmpty()) {
    message = snapshot.bridge_connected ? "大肥鱼在这里。" : "正在等连接恢复。";
  }
  if (has_heard_text) {
    canvas_.setTextColor(kMuted, kPanelLight);
    canvas_.setTextSize(1);
    canvas_.drawString("你说：", 536, 250);
    drawTruncated(String(snapshot.companion.prompt.c_str()), 596, 248, 584);
    canvas_.setTextColor(kGreen, kPanelLight);
    canvas_.drawString("大肥鱼：", 536, 298);
    canvas_.setTextColor(kText, kPanelLight);
    canvas_.setTextSize(2);
    drawWrapped(message, 536, 334, 644, 3, 38);
  } else {
    canvas_.setTextColor(kText, kPanelLight);
    canvas_.setTextSize(2);
    drawWrapped(message, 536, 270, 644, 4, 42);
  }

  canvas_.setTextSize(1);
  canvas_.setTextColor(phone_call_active_ ? kGreen : kMuted, kPanel);
  canvas_.drawString(
      phone_call_active_ ? "● 一来一回，不用每句都点按钮" : "● 随时可以开始一通新的电话",
      502,
      514);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawPairing(const String& connection_detail) {
  canvas_.setTextDatum(top_center);
  canvas_.setTextColor(kText, kBackground);
  canvas_.setTextSize(3);
  canvas_.drawString("大肥鱼配对", kScreenWidth / 2, 52);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, kBackground);
  canvas_.drawString("先用 USB-C 数据线连接电脑，在电脑端生成 6 位配对码", kScreenWidth / 2, 118);
  canvas_.fillRoundRect(430, 150, 420, 48, 12, kPanel);
  canvas_.setTextColor(kOrange, kPanel);
  canvas_.setTextSize(2);
  canvas_.drawString(pairing_code_, kScreenWidth / 2, 160);
  static constexpr const char* keys[12] = {
      "1", "2", "3", "4", "5", "6", "7", "8", "9", "清空", "0", "确定"};
  for (int row = 0; row < 4; ++row) {
    for (int column = 0; column < 3; ++column) {
      const auto x = kKeyX + column * kKeyWidth;
      const auto y = kKeyY + row * kKeyHeight;
      canvas_.fillRoundRect(x + 5, y + 5, kKeyWidth - 10, kKeyHeight - 10, 12, kPanelLight);
      canvas_.setTextColor(kText, kPanelLight);
      canvas_.setTextSize(2);
      canvas_.drawString(keys[row * 3 + column], x + kKeyWidth / 2, y + 26);
    }
  }
  canvas_.setTextColor(kMuted, kBackground);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(bottom_center);
  canvas_.drawString("设备 " + device_id_ + " · Wi-Fi 在 USB 配对后由电脑端设置", kScreenWidth / 2, 680);
  if (!connection_detail.isEmpty()) drawTruncated(connection_detail, 120, 636, 1040);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawPet(const Snapshot& snapshot, const std::uint64_t now_ms) {
  const auto index = frameIndex(snapshot, now_ms);
  drawPetFrame(snapshot, index);
  rendered_pet_frame_index_ = index;
  String pet_name(snapshot.selected_pet_id.c_str());
  const auto selected = std::find_if(
      snapshot.pets.begin(), snapshot.pets.end(),
      [&snapshot](const PetSummary& pet) { return pet.id == snapshot.selected_pet_id; });
  if (selected != snapshot.pets.end() && !selected->display_name.empty()) {
    pet_name = String(selected->display_name.c_str());
  }
  canvas_.setTextColor(kText, kPanel);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
  drawTruncated(pet_name, 62, 546, 332);
  canvas_.setTextColor(phone_call_active_ ? kGreen : kMuted, kPanel);
  canvas_.setTextDatum(middle_center);
  canvas_.drawString(
      phone_call_active_ ? "通话进行中" : "陪着你",
      228,
      590);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawPetFrame(
    const Snapshot& snapshot,
    const std::uint8_t index) {
  String error;
  const auto custom = snapshot.selected_pet_id != "codex-core" && pet_store_ != nullptr &&
      pet_store_->loadFrame(
          snapshot.selected_pet_id.c_str(), index, frame_pixels_,
          static_cast<std::size_t>(kPetFrameWidth) * kPetFrameHeight, error);
  auto drawn = custom;
  if (drawn) {
    canvas_.setSwapBytes(true);
    canvas_.pushImage(36, 108, kPetFrameWidth, kPetFrameHeight, frame_pixels_, kPetTransparentColor);
    canvas_.setSwapBytes(false);
  } else if (
      snapshot.selected_pet_id == "chibi-skadi" &&
      drawBundledPet(index)) {
    drawn = true;
  }
  if (!drawn) {
    drawFallbackPet(snapshot.animation, index % 8);
  }
}

bool Tab5Ui::drawBundledPet(const std::uint8_t frame_index) {
  if (!bundled_pet_ready_) return false;
  const auto row = std::min<std::uint8_t>(frame_index / 8, 8);
  const auto variant = frame_index % 8 >= 4 ? 1 : 0;
  char path[40]{};
  snprintf(path, sizeof(path), "/bundled-pet/r%uf%u.rgb565z", row, variant);
  if (bundled_pet_cached_path_ != path) {
    auto file = SPIFFS.open(path, FILE_READ);
    if (!file || file.size() < 16 || file.size() > 96 * 1024) return false;
    bundled_pet_compressed_buffer_.resize(file.size());
    const auto read = file.read(
        bundled_pet_compressed_buffer_.data(),
        bundled_pet_compressed_buffer_.size());
    file.close();
    if (read != bundled_pet_compressed_buffer_.size()) {
      bundled_pet_buffer_.clear();
      bundled_pet_compressed_buffer_.clear();
      bundled_pet_cached_path_ = "";
      return false;
    }
    const auto* packed = bundled_pet_compressed_buffer_.data();
    const auto unpacked_size =
        static_cast<std::uint32_t>(packed[4]) |
        (static_cast<std::uint32_t>(packed[5]) << 8U) |
        (static_cast<std::uint32_t>(packed[6]) << 16U) |
        (static_cast<std::uint32_t>(packed[7]) << 24U);
    const auto expected_unpacked_size = kBundledPetPixels * 2U;
    if (
        memcmp(packed, "CPZ2", 4) != 0 ||
        unpacked_size != expected_unpacked_size) {
      bundled_pet_buffer_.clear();
      bundled_pet_compressed_buffer_.clear();
      bundled_pet_cached_path_ = "";
      return false;
    }
    bundled_pet_buffer_.resize(unpacked_size);
    auto* decompressor = static_cast<lgfx_tinfl_decompressor*>(
        std::malloc(sizeof(lgfx_tinfl_decompressor)));
    if (decompressor == nullptr) {
      bundled_pet_buffer_.clear();
      bundled_pet_compressed_buffer_.clear();
      bundled_pet_cached_path_ = "";
      return false;
    }
    lgfx_tinfl_init(decompressor);
    auto compressed_bytes = bundled_pet_compressed_buffer_.size() - 8U;
    auto decompressed_bytes = bundled_pet_buffer_.size();
    const auto decompression_status = lgfx_tinfl_decompress(
        decompressor,
        packed + 8,
        &compressed_bytes,
        bundled_pet_buffer_.data(),
        bundled_pet_buffer_.data(),
        &decompressed_bytes,
        TINFL_FLAG_PARSE_ZLIB_HEADER |
            TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
    std::free(decompressor);
    bundled_pet_compressed_buffer_.clear();
    if (
        decompression_status != TINFL_STATUS_DONE ||
        decompressed_bytes != bundled_pet_buffer_.size()) {
      bundled_pet_buffer_.clear();
      bundled_pet_cached_path_ = "";
      return false;
    }
    const auto* data = bundled_pet_buffer_.data();
    for (std::uint16_t source_y = 0; source_y < kBundledPetHeight; ++source_y) {
      const auto next_y = std::min<std::uint16_t>(
          source_y + 1U, kBundledPetHeight - 1U);
      for (std::uint16_t source_x = 0; source_x < kBundledPetWidth; ++source_x) {
        const auto next_x = std::min<std::uint16_t>(
            source_x + 1U, kBundledPetWidth - 1U);
        const auto first = bundledPetColor(
            data, static_cast<std::size_t>(source_y) * kBundledPetWidth + source_x);
        const auto second = bundledPetColor(
            data, static_cast<std::size_t>(source_y) * kBundledPetWidth + next_x);
        const auto third = bundledPetColor(
            data, static_cast<std::size_t>(next_y) * kBundledPetWidth + source_x);
        const auto fourth = bundledPetColor(
            data, static_cast<std::size_t>(next_y) * kBundledPetWidth + next_x);
        const auto destination =
            (static_cast<std::size_t>(source_y) * 2U * kPetFrameWidth) +
            source_x * 2U;
        frame_pixels_[destination] = first;
        frame_pixels_[destination + 1U] =
            blendBundledPetColors(first, second);
        frame_pixels_[destination + kPetFrameWidth] =
            blendBundledPetColors(first, third);
        frame_pixels_[destination + kPetFrameWidth + 1U] =
            blendBundledPetColors(first, second, third, fourth, 4);
      }
    }
    bundled_pet_cached_path_ = path;
  }
  canvas_.setSwapBytes(true);
  canvas_.pushImage(
      36,
      108,
      kPetFrameWidth,
      kPetFrameHeight,
      frame_pixels_,
      kPetTransparentColor);
  canvas_.setSwapBytes(false);
  return true;
}

void Tab5Ui::drawFallbackPet(const Animation animation, const std::uint8_t frame) {
  const auto bob = static_cast<std::int16_t>(
      (animation == Animation::Jumping ? -42 : 0) + (frame % 2 == 0 ? 0 : -8));
  const auto cx = 228;
  const auto cy = 320 + bob;
  canvas_.fillCircle(cx, cy, 128, kPanelLight);
  canvas_.fillTriangle(cx - 106, cy - 78, cx - 54, cy - 164, cx - 12, cy - 104, kPanelLight);
  canvas_.fillTriangle(cx + 106, cy - 78, cx + 54, cy - 164, cx + 12, cy - 104, kPanelLight);
  const auto eye_dx = look_until_ > millis()
      ? static_cast<std::int16_t>(std::cos(look_degrees_ * 3.14159265F / 180.0F) * 12)
      : 0;
  const auto eye_dy = look_until_ > millis()
      ? static_cast<std::int16_t>(std::sin(look_degrees_ * 3.14159265F / 180.0F) * 12)
      : 0;
  canvas_.fillCircle(cx - 48 + eye_dx, cy - 16 + eye_dy, 14, kText);
  canvas_.fillCircle(cx + 48 + eye_dx, cy - 16 + eye_dy, 14, kText);
  if (animation == Animation::Failed) {
    canvas_.drawLine(cx - 26, cy + 58, cx + 26, cy + 40, kRed);
  } else {
    canvas_.drawArc(cx, cy + 30, 42, 31, 20, 160, kGreen);
  }
  canvas_.fillRoundRect(cx - 120, cy + 116, 240, 54, 26, kPanelLight);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(
      stateColor(animation == Animation::Failed ? PresentationState::Blocked : PresentationState::Ready),
      kPanelLight);
  canvas_.setTextSize(2);
  canvas_.drawString("大肥鱼", cx, cy + 143);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawApproval(const Approval& approval) {
  canvas_.fillRoundRect(48, 100, 1184, 584, 22, kPanel);
  canvas_.setTextColor(kOrange, kPanel);
  canvas_.setTextSize(2);
  canvas_.drawString(String(approval.title.c_str()), 88, 140);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kText, kPanel);
  drawWrapped(String(approval.detail.c_str()), 88, 210, 1080, 2, 38);
  canvas_.setTextColor(kMuted, kPanel);
  drawWrapped(String(approval.reason.c_str()), 88, 304, 1080, 2, 34);
  canvas_.fillRoundRect(
      kDeclineButton.x, kDeclineButton.y,
      kDeclineButton.width, kDeclineButton.height, 14, kPanelLight);
  const auto safe = approvalCanAccept(approval);
  canvas_.fillRoundRect(
      kAcceptButton.x, kAcceptButton.y,
      kAcceptButton.width, kAcceptButton.height, 14, safe ? kGreen : kPanelLight);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextSize(2);
  canvas_.setTextColor(kText, kPanelLight);
  canvas_.drawString("拒绝", kDeclineButton.x + kDeclineButton.width / 2,
                     kDeclineButton.y + kDeclineButton.height / 2);
  canvas_.setTextColor(safe ? kBackground : kMuted, safe ? kGreen : kPanelLight);
  canvas_.drawString(safe ? "仅允许本次" : "回 Mac 处理",
                     kAcceptButton.x + kAcceptButton.width / 2,
                     kAcceptButton.y + kAcceptButton.height / 2);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawCompanionCommand(const Companion& companion) {
  canvas_.fillRoundRect(48, 100, 1184, 584, 22, kPanel);
  canvas_.setTextColor(kOrange, kPanel);
  canvas_.setTextSize(2);
  canvas_.drawString("执行这条语音命令？", 88, 140);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kText, kPanel);
  drawWrapped(
      String(companion.prompt.c_str()),
      88,
      210,
      1080,
      4,
      42);
  canvas_.setTextColor(kMuted, kPanel);
  canvas_.drawString("确认后才会执行这项请求；敏感操作仍需再次确认", 88, 410);
  canvas_.fillRoundRect(
      kDeclineButton.x, kDeclineButton.y,
      kDeclineButton.width, kDeclineButton.height, 14, kPanelLight);
  canvas_.fillRoundRect(
      kAcceptButton.x, kAcceptButton.y,
      kAcceptButton.width, kAcceptButton.height, 14, kGreen);
  canvas_.setTextDatum(middle_center);
  canvas_.setTextSize(2);
  canvas_.setTextColor(kText, kPanelLight);
  canvas_.drawString(
      "取消",
      kDeclineButton.x + kDeclineButton.width / 2,
      kDeclineButton.y + kDeclineButton.height / 2);
  canvas_.setTextColor(kBackground, kGreen);
  canvas_.drawString(
      "确认执行",
      kAcceptButton.x + kAcceptButton.width / 2,
      kAcceptButton.y + kAcceptButton.height / 2);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawStatus(
    const Snapshot& snapshot,
    const std::uint64_t now_ms,
    const String& connection_detail) {
  const auto header = themeBackground(active_theme_);
  const auto accent = themeAccent(active_theme_);
  canvas_.fillRect(0, 0, kScreenWidth, 72, header);
  canvas_.drawFastHLine(0, 71, kScreenWidth, themePanelLight(active_theme_));
  drawThemeCrest(34, 36);
  const bool interface_connected = standalone_enabled_ ? standalone_wifi_connected_ : snapshot.bridge_connected;
  if (!interface_connected) canvas_.fillCircle(34, 36, 4, kRed);
  const bool phone_listening = voice_recording_ && voice_mode_ == "phone";
  const bool phone_speaking = phone_call_active_ && speech_playback_active_;
  const bool transcribing = !voice_recording_ && (
      connection_detail == "正在识别" ||
      (phone_call_active_ && connection_detail == "……"));
  const bool chat_thinking = phone_call_active_ &&
      snapshot.companion.mode == "chat" && snapshot.companion.status == "thinking";
  const bool chat_completed = phone_call_active_ &&
      snapshot.companion.mode == "chat" && snapshot.companion.status == "completed" &&
      !snapshot.companion.reply.empty();
  const bool chat_failed = phone_call_active_ &&
      snapshot.companion.mode == "chat" && snapshot.companion.status == "failed";
  String status_text = themeName(active_theme_);
  auto status_color = interface_connected ? kText : kMuted;
  if (standalone_enabled_) {
    status_text = standalone_status_;
    status_color = standalone_wifi_connected_ ? accent : kOrange;
  } else if (phone_speaking) {
    status_text = "通话中 · 播放回复";
    status_color = kGreen;
  } else if (phone_listening) {
    status_text = "通话中 · 我在听";
    status_color = kGreen;
  } else if (transcribing) {
    status_text = "通话中 · 正在识别";
    status_color = accent;
  } else if (chat_thinking) {
    status_text = "通话中 · 正在回复";
    status_color = accent;
  } else if (chat_completed) {
    status_text = "通话中 · 已回复";
    status_color = kGreen;
  } else if (chat_failed) {
    status_text = "通话中 · 请重试";
    status_color = kRed;
  } else if (!snapshot.bridge_connected) {
    if (snapshot.telemetry.transport == TransportKind::Usb) {
      status_text = "USB 在线";
      status_color = kGreen;
    } else if (snapshot.telemetry.transport == TransportKind::Wifi) {
      status_text = "Wi-Fi 在线";
      status_color = kGreen;
    } else if (snapshot.telemetry.transport == TransportKind::Ble) {
      status_text = "蓝牙在线";
      status_color = kGreen;
    } else {
      status_text = "设备离线";
      status_color = kRed;
    }
  }
  (void)connection_detail;
  canvas_.setTextColor(status_color, header);
  const auto showing_theme_name = status_text == themeName(active_theme_);
  canvas_.setFont(showing_theme_name
      ? &fonts::efontCN_24
      : &fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextDatum(middle_left);
  drawTruncated(status_text, 62, 36, 178);

  const auto unix_seconds = currentUnixSeconds(snapshot, now_ms);
  std::time_t now = static_cast<std::time_t>(
      unix_seconds + snapshot.clock.utc_offset_minutes * 60);
  std::tm local{};
  gmtime_r(&now, &local);
  char time_text[8]{};
  char date_text[24]{};
  if (unix_seconds > 1'700'000'000) {
    static constexpr const char* kWeekdays[]{
        "周日", "周一", "周二", "周三", "周四", "周五", "周六"};
    snprintf(time_text, sizeof(time_text), "%02d:%02d", local.tm_hour, local.tm_min);
    snprintf(
        date_text,
        sizeof(date_text),
        "%02d/%02d  %s",
        local.tm_mon + 1,
        local.tm_mday,
        kWeekdays[local.tm_wday]);
  } else {
    snprintf(time_text, sizeof(time_text), "--:--");
    snprintf(date_text, sizeof(date_text), "--/--");
  }
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextColor(kText, header);
  canvas_.setTextSize(1);
  canvas_.drawString(time_text, 250, 36);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, header);
  canvas_.drawString(date_text, 410, 36);

  const auto transport_x = 1100;
  const auto transport_color = interface_connected ? accent : kMuted;
  canvas_.setTextColor(transport_color, header);
  if ((standalone_enabled_ && standalone_wifi_connected_) || snapshot.telemetry.transport == TransportKind::Wifi) {
    canvas_.drawArc(transport_x, 37, 20, 17, 210, 330, transport_color);
    canvas_.drawArc(transport_x, 37, 12, 9, 215, 325, transport_color);
    canvas_.fillCircle(transport_x, 43, 3, transport_color);
  } else {
    canvas_.drawLine(transport_x - 18, 38, transport_x + 10, 38, transport_color);
    canvas_.drawLine(transport_x + 10, 38, transport_x + 18, 30, transport_color);
    canvas_.drawLine(transport_x + 10, 38, transport_x + 18, 46, transport_color);
    canvas_.drawLine(transport_x + 18, 30, transport_x + 18, 24, transport_color);
    canvas_.fillCircle(transport_x + 18, 47, 3, transport_color);
  }

  const auto battery = std::min<std::uint8_t>(snapshot.telemetry.battery_percent, 100);
  canvas_.setTextDatum(middle_right);
  canvas_.setTextColor(kText, header);
  canvas_.drawString(String(battery) + "%", 1182, 36);
  canvas_.drawRoundRect(1194, 25, 42, 22, 4, kMuted);
  canvas_.fillRect(1236, 31, 4, 10, kMuted);
  canvas_.fillRoundRect(
      1197,
      28,
      36 * battery / 100,
      16,
      2,
      snapshot.telemetry.charging ? kGreen : accent);
  canvas_.setTextDatum(top_left);
  canvas_.setTextSize(1);
  canvas_.setFont(&fonts::efontCN_16);
}

void Tab5Ui::drawQuota(const Snapshot& snapshot) {
  const auto panel = themePanel(active_theme_);
  const auto panel_light = themePanelLight(active_theme_);
  const auto border = themeBorder(active_theme_);
  const auto accent = themeAccent(active_theme_);
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextDatum(top_center);
  canvas_.setTextColor(border, panel);
  canvas_.setTextSize(1);
  canvas_.drawString("CODEX 本周额度", 856, 108);
  canvas_.drawFastHLine(748, 148, 216, border);
  const auto used = snapshot.quota.available ? snapshot.quota.used_percent : 0;
  const auto remaining = snapshot.quota.available ? 100 - used : 0;
  const auto quota_color = used >= 90 ? kRed : accent;
  canvas_.drawArc(820, 238, 74, 64, 0, 360, panel_light);
  canvas_.drawCircle(820, 238, 82, panel_light);
  if (snapshot.quota.available) {
    canvas_.drawArc(
        820,
        238,
        74,
        64,
        0,
        std::max<std::int16_t>(4, remaining * 360 / 100),
        quota_color);
  }
  canvas_.setTextDatum(middle_center);
  canvas_.setTextColor(snapshot.quota.available ? kText : kMuted, panel);
  canvas_.setTextSize(2);
  canvas_.drawString(
      snapshot.quota.available
          ? String(remaining) + "%"
          : "--",
      820,
      224);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("剩余", 820, 274);
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(snapshot.quota.available ? kRed : kMuted, panel);
  canvas_.setFont(&fonts::efontCN_24);
  canvas_.setTextSize(1);
  canvas_.drawString(
      snapshot.quota.available ? String(used) + "%" : "--",
      938,
      202);
  canvas_.setFont(&fonts::efontCN_16);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString("已用", 940, 246);
  String reset_label = "重置时间 ";
  if (
      snapshot.quota.available &&
      snapshot.quota.resets_at >= 1'700'000'000ULL &&
      snapshot.quota.resets_at <= 4'102'444'800ULL) {
    reset_label += formatLocalTime(
        snapshot.quota.resets_at * 1'000ULL,
        snapshot.clock.utc_offset_minutes,
        true);
  } else {
    reset_label += "--/-- --:--";
  }
  canvas_.setTextDatum(top_center);
  canvas_.setTextColor(kMuted, panel);
  canvas_.drawString(reset_label, 856, 300);
  canvas_.setTextDatum(top_left);
}

void Tab5Ui::drawTokenSummary(const Snapshot& snapshot) {
  constexpr Rect panel{854, 88, 402, 130};
  canvas_.fillRoundRect(panel.x, panel.y, panel.width, panel.height, 16, kPanel);
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(kMuted, kPanel);
  canvas_.setTextSize(1);
  canvas_.drawString("TOKEN", 876, 106);
  const auto task_tokens = snapshot.tokens.total;
  canvas_.setTextColor(kText, kPanel);
  canvas_.setTextSize(2);
  canvas_.drawString(compactNumber(task_tokens), 876, 136);
  canvas_.setTextSize(1);
  canvas_.setTextColor(kMuted, kPanel);
  canvas_.drawString("当前任务", 1000, 146);
  canvas_.drawString(
      snapshot.account_tokens.today_available
          ? "今日 " + compactNumber(snapshot.account_tokens.today)
          : "今日 --",
      876,
      184);
  canvas_.drawString(
      "累计 " + compactNumber(snapshot.account_tokens.lifetime),
      1060,
      184);
}

void Tab5Ui::drawTaskList(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  constexpr Rect panel{448, 234, 808, 462};
  canvas_.fillRoundRect(panel.x, panel.y, panel.width, panel.height, 16, kPanel);
  canvas_.setTextDatum(top_left);
  canvas_.setTextColor(kText, kPanel);
  canvas_.setTextSize(1);
  canvas_.drawString("任务", 470, 252);
  canvas_.setTextColor(kBlue, kPanel);
  canvas_.drawString(
      String(snapshot.task_counts.active) + " 个进行中",
      536,
      252);
  canvas_.setTextDatum(top_right);
  canvas_.setTextColor(kMuted, kPanel);
  canvas_.drawString(
      "显示 " + String(snapshot.task_counts.visible) + "/" +
          String(snapshot.task_counts.total),
      1218,
      252);
  canvas_.setTextDatum(top_left);

  const auto maximum_scroll = std::max<std::int32_t>(
      0,
      static_cast<std::int32_t>(snapshot.tasks.size()) * kTaskRowHeight -
          kTaskListArea.height);
  task_scroll_pixels_ = static_cast<std::int16_t>(
      std::min<std::int32_t>(task_scroll_pixels_, maximum_scroll));
  if (snapshot.tasks.empty()) {
    canvas_.setTextColor(kMuted, kPanel);
    canvas_.setTextDatum(middle_center);
    canvas_.drawString("暂无任务 · Bridge 已连接", 840, 476);
    canvas_.setTextDatum(top_left);
    return;
  }

  const auto now_seconds = currentUnixSeconds(snapshot, now_ms);
  const auto first_index = static_cast<std::size_t>(
      task_scroll_pixels_ / kTaskRowHeight);
  const auto pixel_offset = task_scroll_pixels_ % kTaskRowHeight;
  const auto end = std::min<std::size_t>(
      snapshot.tasks.size(),
      first_index + kVisibleTaskRows + 1);
  canvas_.setClipRect(
      kTaskListArea.x,
      kTaskListArea.y,
      kTaskListArea.width,
      kTaskListArea.height);
  for (std::size_t index = first_index; index < end; ++index) {
    const auto& task = snapshot.tasks[index];
    const auto row = static_cast<std::int16_t>(index - first_index);
    const auto y = kTaskListArea.y + row * kTaskRowHeight - pixel_offset;
    const auto background = index % 2 == 0 ? kPanelLight : kPanel;
    canvas_.fillRoundRect(464, y, 758, 64, 10, background);
    canvas_.fillCircle(482, y + 22, 6, stateColor(task.state));
    canvas_.setTextColor(kText, background);
    canvas_.setTextSize(1);
    drawTruncated(String(task.title.c_str()), 500, y + 10, 500);
    canvas_.setTextDatum(top_right);
    canvas_.setTextColor(stateColor(task.state), background);
    canvas_.drawString(shortStateLabel(task.state), 1202, y + 10);
    canvas_.setTextColor(kMuted, background);
    String recency = "--";
    if (now_seconds > 0 && task.updated_at > 0) {
      const auto age = now_seconds > task.updated_at
          ? now_seconds - task.updated_at
          : 0;
      if (age < 60) recency = "刚刚";
      else if (age < 3600) recency = String(age / 60) + " 分钟前";
      else if (age < 86400) recency = String(age / 3600) + " 小时前";
      else recency = String(age / 86400) + " 天前";
    }
    canvas_.drawString(recency, 1202, y + 36);
    canvas_.setTextDatum(top_left);
    canvas_.drawString(compactNumber(task.tokens) + " tok", 500, y + 36);
    if (task.progress.known) {
      canvas_.drawRoundRect(684, y + 43, 270, 8, 4, kMuted);
      canvas_.fillRoundRect(
          686,
          y + 45,
          266 * task.progress.percent / 100,
          4,
          2,
          kBlue);
      canvas_.drawString(String(task.progress.percent) + "%", 964, y + 36);
    } else if (task.state == PresentationState::Running) {
      const auto phase = static_cast<std::int16_t>((now_ms / 40) % 210);
      canvas_.drawRoundRect(684, y + 43, 270, 8, 4, kMuted);
      canvas_.fillRoundRect(686 + phase, y + 45, 54, 4, 2, kBlue);
    }
  }
  canvas_.clearClipRect();

  if (maximum_scroll > 0) {
    constexpr std::int16_t track_y = 290;
    constexpr std::int16_t track_height = 360;
    const auto thumb_height = std::max<std::int16_t>(
        48,
        track_height * kTaskListArea.height /
            (snapshot.tasks.size() * kTaskRowHeight));
    const auto travel = track_height - thumb_height;
    const auto thumb_y = track_y +
        travel * task_scroll_pixels_ / std::max<std::int32_t>(maximum_scroll, 1);
    canvas_.fillRoundRect(1236, track_y, 6, track_height, 3, kPanelLight);
    canvas_.fillRoundRect(1236, thumb_y, 6, thumb_height, 3, kBlue);
  }
}

void Tab5Ui::pushCanvasRegion(const Rect& bounds) {
  if (region_pixels_ == nullptr || bounds.width > kRegionBufferWidth) return;
  M5.Display.startWrite();
  for (std::int16_t offset = 0; offset < bounds.height; offset += kRegionChunkRows) {
    const auto rows = static_cast<std::int16_t>(
        std::min<std::int32_t>(kRegionChunkRows, bounds.height - offset));
    canvas_.readRect(
        bounds.x,
        bounds.y + offset,
        bounds.width,
        rows,
        region_pixels_);
    M5.Display.pushImage(
        bounds.x,
        bounds.y + offset,
        bounds.width,
        rows,
        region_pixels_);
  }
  M5.Display.endWrite();
}

void Tab5Ui::drawChevron(const Rect& bounds, const bool points_right) {
  const auto cx = bounds.x + bounds.width / 2;
  const auto cy = bounds.y + bounds.height / 2;
  const auto direction = points_right ? 1 : -1;
  canvas_.drawLine(cx - 8 * direction, cy - 11, cx + 6 * direction, cy, kText);
  canvas_.drawLine(cx + 6 * direction, cy, cx - 8 * direction, cy + 11, kText);
}

std::uint64_t Tab5Ui::currentUnixSeconds(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  if (snapshot.clock.unix_ms != 0 &&
      snapshot.clock.unix_ms != last_clock_unix_ms_) {
    last_clock_unix_ms_ = snapshot.clock.unix_ms;
    clock_received_at_ms_ = now_ms;
  }
  if (last_clock_unix_ms_ > 0) {
    return (last_clock_unix_ms_ +
            (now_ms >= clock_received_at_ms_ ? now_ms - clock_received_at_ms_ : 0)) /
        1000;
  }
  const auto local = std::time(nullptr);
  return local > 1'700'000'000 ? static_cast<std::uint64_t>(local) : 0;
}

DeskTheme Tab5Ui::themeForSnapshot(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  const auto unix_seconds = currentUnixSeconds(snapshot, now_ms);
  if (unix_seconds <= 1'700'000'000) return DeskTheme::Standby;
  auto local_seconds = static_cast<std::time_t>(
      unix_seconds + snapshot.clock.utc_offset_minutes * 60);
  std::tm local{};
  gmtime_r(&local_seconds, &local);
  return themeForLocalHour(local.tm_hour);
}

std::uint64_t Tab5Ui::focusRemainingSeconds(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  const auto& focus = snapshot.assistant.focus;
  if (!focus.active()) return 0;
  if (focus.status == "paused") {
    return (focus.remaining_ms + 999) / 1'000;
  }
  const auto now = currentUnixSeconds(snapshot, now_ms) * 1'000;
  if (now == 0 || focus.ends_at <= now) return 0;
  return (focus.ends_at - now + 999) / 1'000;
}

String Tab5Ui::formatLocalTime(
    const std::uint64_t unix_ms,
    const std::int16_t utc_offset_minutes,
    const bool include_date) const {
  if (unix_ms < 1'700'000'000'000ULL) {
    return include_date ? "--/-- --:--" : "--:--";
  }
  const auto seconds = unix_ms / 1'000;
  std::time_t value = static_cast<std::time_t>(
      seconds + static_cast<std::int64_t>(utc_offset_minutes) * 60);
  std::tm local{};
  gmtime_r(&value, &local);
  char text[24]{};
  if (include_date) {
    snprintf(
        text,
        sizeof(text),
        "%02d/%02d %02d:%02d",
        local.tm_mon + 1,
        local.tm_mday,
        local.tm_hour,
        local.tm_min);
  } else {
    snprintf(text, sizeof(text), "%02d:%02d", local.tm_hour, local.tm_min);
  }
  return String(text);
}

void Tab5Ui::drawTruncated(
    const String& text,
    const std::int16_t x,
    const std::int16_t y,
    const std::int16_t width) {
  if (width <= 0) return;
  if (canvas_.textWidth(text) <= width) {
    canvas_.drawString(text, x, y);
    return;
  }
  constexpr const char* suffix = "...";
  const auto available = std::max<std::int16_t>(
      0,
      width - canvas_.textWidth(suffix));
  String fitted;
  for (std::size_t index = 0; index < text.length();) {
    const auto bytes = std::min(
        utf8CharacterLength(text[index]),
        text.length() - index);
    const auto next = fitted + text.substring(index, index + bytes);
    if (canvas_.textWidth(next) > available) break;
    fitted = next;
    index += bytes;
  }
  canvas_.drawString(fitted + suffix, x, y);
}

void Tab5Ui::drawWrapped(
    const String& text,
    const std::int16_t x,
    std::int16_t y,
    const std::int16_t width,
    const std::uint8_t maximum_lines,
    const std::int16_t line_height) {
  String line;
  std::uint8_t line_count = 0;
  for (std::size_t index = 0; index < text.length();) {
    const auto bytes = std::min(utf8CharacterLength(text[index]), text.length() - index);
    const auto character = text.substring(index, index + bytes);
    index += bytes;
    if (character == "\n") {
      canvas_.drawString(line, x, y);
      line = "";
      y += line_height;
      if (++line_count >= maximum_lines) return;
      continue;
    }
    const auto candidate = line + character;
    if (!line.isEmpty() && canvas_.textWidth(candidate) > width) {
      canvas_.drawString(line, x, y);
      line = character;
      y += line_height;
      if (++line_count >= maximum_lines) return;
    } else {
      line = candidate;
    }
  }
  if (!line.isEmpty() && line_count < maximum_lines) {
    canvas_.drawString(line, x, y);
  }
}

std::uint8_t Tab5Ui::frameIndex(
    const Snapshot& snapshot,
    const std::uint64_t now_ms) {
  if (look_until_ > now_ms && !snapshot.pets.empty()) {
    const auto selected = std::find_if(
        snapshot.pets.begin(), snapshot.pets.end(),
        [&snapshot](const PetSummary& pet) { return pet.id == snapshot.selected_pet_id; });
    if (selected != snapshot.pets.end() && selected->sprite_version == 2) {
      return static_cast<std::uint8_t>(72 + lookDirectionIndex(look_degrees_));
    }
  }
  animation_player_.set(snapshot.animation, now_ms);
  const auto& spec = animationSpec(snapshot.animation);
  return static_cast<std::uint8_t>(spec.row * 8 + animation_player_.frame(now_ms));
}

}  // namespace codex::firmware
