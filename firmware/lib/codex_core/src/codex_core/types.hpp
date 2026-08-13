#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace codex {

enum class PresentationState : std::uint8_t {
  Ready,
  Running,
  NeedsInput,
  Reviewing,
  Completed,
  Blocked,
};

enum class Animation : std::uint8_t {
  Idle,
  RunningRight,
  RunningLeft,
  Waving,
  Jumping,
  Failed,
  Waiting,
  Running,
  Review,
};

enum class TransportKind : std::uint8_t {
  Offline,
  Usb,
  Wifi,
  Ble,
};

enum class ThreadKind : std::uint8_t {
  Conversation,
  Project,
};

enum class ConversationRole : std::uint8_t {
  User,
  Assistant,
};

struct Approval {
  bool present = false;
  bool safe_to_approve = false;
  std::string request_id;
  std::string title;
  std::string detail;
  std::string reason;
};

struct Companion {
  std::string status = "idle";
  std::string mode;
  std::string request_id;
  std::string prompt;
  std::string reply;
  std::string error;

  bool awaitingConfirmation() const {
    return status == "awaiting-confirmation" && mode == "command" &&
        !request_id.empty() && !prompt.empty();
  }
};

struct Telemetry {
  std::uint8_t battery_percent = 100;
  bool charging = false;
  std::int16_t wifi_rssi = 0;
  TransportKind transport = TransportKind::Offline;
};

struct TokenLevel {
  std::uint64_t total = 0;
  std::uint32_t level = 1;
  std::uint32_t current = 0;
  std::uint32_t target = 50'000;
};

struct PetSummary {
  std::string id;
  std::string display_name;
  std::uint8_t sprite_version = 2;
  bool builtin = false;
};

struct TaskProgress {
  bool known = false;
  std::uint32_t completed = 0;
  std::uint32_t total = 0;
  std::uint8_t percent = 0;
};

struct TaskSummary {
  std::string id;
  std::string title;
  ThreadKind kind = ThreadKind::Conversation;
  std::string workspace;
  PresentationState state = PresentationState::Ready;
  std::uint64_t updated_at = 0;
  std::uint64_t tokens = 0;
  TaskProgress progress;
};

struct ConversationMessage {
  std::string id;
  ConversationRole role = ConversationRole::Assistant;
  std::string text;
};

struct ThreadDetail {
  bool visible = false;
  bool loading = false;
  bool truncated = false;
  std::string thread_id;
  std::string title;
  ThreadKind kind = ThreadKind::Conversation;
  std::string workspace;
  std::string error;
  std::uint16_t total_messages = 0;
  std::vector<ConversationMessage> messages;
};

struct TaskCounts {
  std::uint16_t total = 0;
  std::uint16_t active = 0;
  std::uint16_t visible = 0;
};

struct Quota {
  bool available = false;
  std::uint8_t used_percent = 0;
  std::uint64_t resets_at = 0;
  std::uint32_t window_minutes = 0;
  std::string name = "Codex";
};

struct AccountTokens {
  std::uint64_t lifetime = 0;
  std::uint64_t today = 0;
  bool today_available = false;
};

struct Clock {
  std::uint64_t unix_ms = 0;
  std::int16_t utc_offset_minutes = 0;
};

struct FocusPreset {
  std::string id;
  std::string label;
  std::uint16_t focus_minutes = 25;
  std::uint8_t rest_minutes = 5;
};

struct FocusState {
  std::string status = "idle";
  std::string preset_id;
  std::uint16_t focus_minutes = 0;
  std::uint8_t rest_minutes = 0;
  std::uint64_t started_at = 0;
  std::uint64_t ends_at = 0;
  std::uint64_t remaining_ms = 0;
  std::string paused_phase;
  std::uint32_t completed_rounds = 0;
  std::uint32_t minutes_today = 0;
  std::uint16_t rounds_today = 0;

  bool active() const {
    return status == "focusing" || status == "resting" || status == "paused";
  }
};

struct ReminderSummary {
  bool present = false;
  std::string id;
  std::string text;
  std::uint64_t due_at = 0;
};

struct CalendarEventSummary {
  bool present = false;
  std::string id;
  std::string title;
  std::uint64_t starts_at = 0;
  std::uint64_t ends_at = 0;
};

struct CalendarSummary {
  bool enabled = false;
  std::string status = "disabled";
  CalendarEventSummary next_event;
  std::uint8_t all_day_count = 0;
  std::string error;
};

struct SceneSummary {
  std::string id;
  std::string label;
  std::string icon;
};

struct WeatherHourSummary {
  std::string time;
  std::int16_t temperature_c = 0;
  std::uint16_t weather_code = 0;
};

struct WeatherSummary {
  bool enabled = false;
  std::string status = "disabled";
  std::string location_label;
  std::int16_t temperature_c = 0;
  std::uint16_t weather_code = 0;
  std::string condition;
  std::int16_t minimum_c = 0;
  std::int16_t maximum_c = 0;
  bool precipitation_available = false;
  std::uint8_t precipitation_probability = 0;
  std::string air_quality;
  std::vector<WeatherHourSummary> hourly;
  std::uint64_t updated_at = 0;
  std::string error;

  bool available() const {
    return enabled && (status == "ready" || status == "stale");
  }
};

struct QuoteSummary {
  bool enabled = false;
  std::string status = "disabled";
  std::string text;
  std::string attribution;
  std::string tone;
  std::uint64_t updated_at = 0;
  std::string error;
};

struct LyricLineSummary {
  std::uint32_t start_ms = 0;
  std::string text;
  bool active = false;
};

struct MediaSummary {
  std::string status = "unavailable";
  std::string title;
  std::string artist;
  std::string album;
  std::uint64_t duration_ms = 0;
  std::uint64_t position_ms = 0;
  float playback_rate = 0.0F;
  std::string lyrics_status = "idle";
  std::vector<LyricLineSummary> lyric_lines;
  std::uint64_t updated_at = 0;
  std::string error;
};

struct ClipboardItemSummary {
  std::string id;
  std::string preview;
  std::string kind = "text";
  std::uint64_t captured_at = 0;
};

struct ClipboardSummary {
  std::string status = "unavailable";
  std::string source = "system";
  std::vector<ClipboardItemSummary> items;
  bool sensitive_hidden = false;
  std::uint64_t updated_at = 0;
  std::string error;
};

struct MacStatusSummary {
  std::string status = "failed";
  std::int16_t cpu_percent = -1;
  std::int16_t memory_percent = -1;
  std::uint64_t memory_used_bytes = 0;
  std::uint64_t memory_total_bytes = 0;
  std::int16_t disk_percent = -1;
  std::uint64_t disk_free_bytes = 0;
  std::int16_t battery_percent = -1;
  bool charging_available = false;
  bool charging = false;
  std::string ip_address;
  std::uint64_t uptime_seconds = 0;
  std::uint64_t updated_at = 0;
  std::string error;
};

struct NotificationSummary {
  std::string id;
  std::string type;
  std::string title;
  std::string detail;
  std::uint64_t occurred_at = 0;
};

struct AssistantEvent {
  bool present = false;
  std::string id;
  std::string type;
  std::string subject_id;
  std::string title;
  std::string detail;
  std::uint64_t occurred_at = 0;
  std::vector<std::string> actions;
};

struct AssistantState {
  bool event_speech_enabled = true;
  bool voice_reminder_enabled = true;
  std::vector<FocusPreset> focus_presets;
  std::vector<SceneSummary> scenes;
  FocusState focus;
  std::uint16_t pending_reminder_count = 0;
  ReminderSummary next_reminder;
  CalendarSummary calendar;
  WeatherSummary weather;
  QuoteSummary quote;
  MediaSummary media;
  ClipboardSummary clipboard;
  MacStatusSummary mac_status;
  std::vector<NotificationSummary> notifications;
  AssistantEvent event;
};

struct RuntimeCapabilities {
  bool voice = false;
  bool vision = false;
  bool sound = false;
  bool desk_assistant = false;
};

struct Snapshot {
  std::uint64_t revision = 0;
  bool bridge_connected = false;
  PresentationState state = PresentationState::Ready;
  Animation animation = Animation::Idle;
  std::string task_id;
  std::string task_title;
  std::vector<TaskSummary> tasks;
  TaskCounts task_counts;
  std::string selected_pet_id = "codex-core";
  std::vector<PetSummary> pets{{"codex-core", "Codex Core", 2, true}};
  TokenLevel tokens;
  AccountTokens account_tokens;
  Quota quota;
  Clock clock;
  Approval approval;
  Companion companion;
  AssistantState assistant;
  RuntimeCapabilities capabilities;
  Telemetry telemetry;
};

const char* animationName(Animation animation);
const char* stateName(PresentationState state);
bool parseAnimation(const std::string& value, Animation& animation);
bool parsePresentationState(const std::string& value, PresentationState& state);

}  // namespace codex
