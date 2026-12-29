#pragma once

#include <Arduino.h>
#include <M5Unified.h>

#include <array>
#include <cstdint>

#include "codex_core/animation.hpp"
#include "codex_core/input.hpp"
#include "codex_core/theme.hpp"
#include "codex_core/types.hpp"
#include "pet_store.hpp"
#include "life_commands.hpp"

namespace codex::firmware {

enum class UiPage : std::uint8_t {
  Home,
  Focus,
  Record,
  Scenes,
  More,
  Music,
  Clipboard,
  MacStatus,
  Notifications,
  WorkStatus,
};

enum class UiActionType : std::uint8_t {
  None,
  PreviousPet,
  NextPet,
  AcceptApproval,
  DeclineApproval,
  VoiceStart,
  VoiceStop,
  VoiceEndCall,
  CameraCapture,
  FocusStart,
  FocusPause,
  FocusResume,
  FocusStop,
  FocusSkip,
  ReminderComplete,
  ReminderSnooze,
  ReminderDismiss,
  SceneRun,
  MediaControl,
  ClipboardCopy,
  EventDismiss,
  Navigate,
  SubmitPairingCode,
};

struct UiAction {
  UiActionType type = UiActionType::None;
  String value;
  String option;
};

class Tab5Ui {
 public:
  bool begin(PetStore& pet_store, const String& device_id, const String& setup_code);
  UiAction poll(const Snapshot& snapshot, std::uint64_t now_ms, bool paired);
  void render(
      const Snapshot& snapshot,
      std::uint64_t now_ms,
      bool paired,
      const String& connection_detail,
      std::uint8_t transfer_progress);
  void describeIdlePreview(JsonObject result) const;
  const life::World* resident() const { return room_ ? &room_->world() : nullptr; }
  bool inspire(std::uint32_t after, life::Inspiration idea) {
    return room_ && room_->inspire(after, idea);
  }
  bool lifeRequest(const String& command, JsonObjectConst payload, JsonObject result) {
    if (!room_ || !room_->available()) return false;
    if (command != "life.query" && (!pet_store_ || !pet_store_->available() || pet_store_->transferActive() ||
        camera_busy_ || phone_call_active_ || voice_recording_)) return false;
    return lifeCommand(*room_, command, payload, result, millis());
  }
  void callFailed(const String& detail) { if (room_) room_->callFailed(detail); }
  bool approvalCanAccept(const Approval& approval) const;
  void setVoiceRecording(bool recording, const String& mode = "");
  void setPhoneCallActive(bool active);
  void setSpeechPlaybackActive(bool active);
  void setStandaloneStatus(bool enabled, bool wifi_connected, const String& text);
  void setCameraBusy(bool busy);
  void acceptRemotePointer(
      Point point,
      bool down,
      bool inside,
      std::int8_t scroll,
      std::uint64_t now_ms);
  bool beginClipboardThumbnail(
      const String& clipboard_id,
      const String& sha256,
      std::size_t total_bytes,
      std::uint16_t width,
      std::uint16_t height,
      String& error);
  bool acceptClipboardThumbnailChunk(
      const String& clipboard_id,
      const String& sha256,
      std::size_t offset,
      const std::uint8_t* data,
      std::size_t byte_count,
      String& error);
  bool commitClipboardThumbnail(
      const String& clipboard_id,
      const String& sha256,
      String& error);
  void clearRemotePointer();
  void renderRemotePointer(std::uint64_t now_ms);
  void invalidate();
  void suspendBundledStorageForCamera();
  bool resumeBundledStorageAfterCamera();

 private:
  enum class TouchSource : std::uint8_t { None, Physical, Remote };
  struct RemotePointerEvent {
    Point point{};
    bool down = false;
    bool inside = false;
    std::int8_t scroll = 0;
  };
  struct ClipboardThumbnail {
    String clipboard_id;
    String sha256;
    std::vector<std::uint8_t> jpeg;
  };

  UiAction pollTouch(const Snapshot& snapshot, std::uint64_t now_ms, bool paired);
  UiAction dispatchTouch(
      const Snapshot& snapshot,
      std::uint64_t now_ms,
      bool paired,
      Point point,
      TouchPhase phase,
      TouchSource source);
  UiAction mapInputAction(const InputAction& action);
  UiAction pageTouch(
      const Snapshot& snapshot,
      Point point,
      TouchPhase phase,
      std::uint64_t now_ms);
  UiAction eventAction(const Snapshot& snapshot, std::size_t action_index);
  void navigate(UiPage page);
  UiAction pairingTouch(Point point, TouchPhase phase);
  void drawPairingCode();
  void drawNormal(
      const Snapshot& snapshot,
      std::uint64_t now_ms,
      const String& connection_detail,
      std::uint8_t transfer_progress);
  void drawPairing(const String& connection_detail);
  void drawPet(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawPetFrame(const Snapshot& snapshot, std::uint8_t frame_index);
  bool drawBundledPet(std::uint8_t frame_index);
  void drawFallbackPet(Animation animation, std::uint8_t frame);
  void drawApproval(const Approval& approval);
  void drawCompanionCommand(const Companion& companion);
  void drawConversation(
      const Snapshot& snapshot,
      const String& connection_detail);
  void drawHome(const Snapshot& snapshot, std::uint64_t now_ms);
  bool drawIdlePreviewFrame(std::uint8_t frame);
  void drawIdlePreviewSwitch();
  std::uint32_t idle_preview_draws_ = 0;
  std::uint32_t idle_preview_blinks_ = 0;
  bool idle_preview_visible_ = true;
  std::uint8_t idle_preview_frame_ = UINT8_MAX;
  bool drawThemeScene(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawThemeMotion(const Snapshot& snapshot, std::uint64_t now_ms);
  void pushThemeMotionRegions(const Snapshot& snapshot);
  void drawStandbyScene(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawWeatherCard(const WeatherSummary& weather);
  void drawQuoteCard(const QuoteSummary& quote);
  void drawPetPanel(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawFocusPage(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawFocusCountdown(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawRecordPage(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawScenesPage(const Snapshot& snapshot);
  void drawMorePage(const Snapshot& snapshot);
  void drawMusicPage(const Snapshot& snapshot, std::uint64_t now_ms);
  void drawClipboardPage(const Snapshot& snapshot);
  void drawClipboardViewport(const Snapshot& snapshot, bool draw_footer);
  void pushClipboardViewport();
  void drawMacStatusPage(const Snapshot& snapshot);
  void drawNotificationsPage(const Snapshot& snapshot);
  void drawWorkStatusPage(const Snapshot& snapshot);
  void drawAssistantEvent(const AssistantEvent& event);
  void drawPageHeader(const String& title, const String& subtitle = "");
  void drawThemeCardFrame(const Rect& bounds);
  void drawThemeCrest(std::int16_t x, std::int16_t y);
  void drawFeatherIcon(std::int16_t x, std::int16_t y);
  void drawActionButton(
      const Rect& bounds,
      const String& label,
      std::uint16_t color = 0);
  void drawStatus(
      const Snapshot& snapshot,
      std::uint64_t now_ms,
      const String& connection_detail);
  void drawQuota(const Snapshot& snapshot);
  void drawTokenSummary(const Snapshot& snapshot);
  void drawTaskList(const Snapshot& snapshot, std::uint64_t now_ms);
  void pushCanvasRegion(const Rect& bounds);
  void drawChevron(const Rect& bounds, bool points_right);
  void drawTruncated(const String& text, std::int16_t x, std::int16_t y, std::int16_t width);
  void drawWrapped(
      const String& text,
      std::int16_t x,
      std::int16_t y,
      std::int16_t width,
      std::uint8_t maximum_lines,
      std::int16_t line_height);
  std::uint8_t frameIndex(const Snapshot& snapshot, std::uint64_t now_ms);
  std::uint64_t currentUnixSeconds(
      const Snapshot& snapshot,
      std::uint64_t now_ms);
  DeskTheme themeForSnapshot(
      const Snapshot& snapshot,
      std::uint64_t now_ms);
  std::uint64_t focusRemainingSeconds(
      const Snapshot& snapshot,
      std::uint64_t now_ms);
  String formatLocalTime(
      std::uint64_t unix_ms,
      std::int16_t utc_offset_minutes,
      bool include_date = false) const;

  static constexpr std::int16_t kScreenWidth = 1280;
  static constexpr std::int16_t kScreenHeight = 720;
  static constexpr Rect kThemeSceneArea{0, 72, 420, 648};
  static constexpr Rect kPetArea{24, 88, 408, 608};
  static constexpr Rect kPetSpriteArea{36, 108, 384, 416};
  static constexpr Rect kPreviousPetButton{44, 636, 64, 44};
  static constexpr Rect kNextPetButton{348, 636, 64, 44};
  static constexpr Rect kPhoneCallButton{112, 626, 132, 56};
  static constexpr Rect kCameraButton{254, 626, 96, 56};
  static constexpr Rect kConversationArea{464, 88, 792, 594};
  static constexpr Rect kHomeOverviewCard{432, 88, 824, 248};
  static constexpr Rect kHomeScenesButton{1032, 112, 208, 104};
  static constexpr Rect kHomeMoreButton{1032, 220, 208, 104};
  static constexpr Rect kHomeWeatherCard{432, 352, 320, 326};
  static constexpr Rect kHomeQuoteCard{768, 352, 488, 326};
  static constexpr Rect kBackButton{32, 94, 108, 54};
  static constexpr Rect kFocusCountdownArea{190, 178, 900, 130};
  static constexpr Rect kFocusPrimaryButton{190, 520, 360, 112};
  static constexpr Rect kFocusSecondaryButton{580, 520, 260, 112};
  static constexpr Rect kFocusTertiaryButton{870, 520, 220, 112};
  static constexpr Rect kRecordVoiceButton{250, 226, 780, 156};
  static constexpr Rect kMoreMusicButton{160, 176, 470, 132};
  static constexpr Rect kMoreClipboardButton{650, 176, 470, 132};
  static constexpr Rect kMoreMacStatusButton{160, 332, 470, 132};
  static constexpr Rect kMoreNotificationsButton{650, 332, 470, 132};
  static constexpr Rect kMoreWorkButton{160, 488, 470, 132};
  static constexpr Rect kMoreCameraButton{650, 488, 470, 132};
  static constexpr Rect kMediaPreviousButton{470, 590, 190, 68};
  static constexpr Rect kMediaPlayButton{678, 590, 310, 68};
  static constexpr Rect kMediaNextButton{1006, 590, 190, 68};
  static constexpr Rect kClipboardListArea{160, 176, 960, 440};
  static constexpr Rect kClipboardViewportLeft{160, 176, 490, 440};
  static constexpr Rect kClipboardViewportRight{650, 176, 492, 440};
  static constexpr std::int16_t kClipboardRowStride = 112;
  static constexpr Rect kEventCard{48, 100, 1184, 584};
  static constexpr Rect kTaskListArea{464, 288, 758, 390};
  static constexpr Rect kDeclineButton{540, 554, 292, 104};
  static constexpr Rect kAcceptButton{864, 554, 356, 104};
  static constexpr InputLayout kInputLayout{
      kPetArea,
      kDeclineButton,
      kAcceptButton,
      {228, 320},
      96,
  };

  LifeRoom* room_ = nullptr;
  bool room_visible_ = false;
  bool room_drawn_ = false;
  PetStore* pet_store_ = nullptr;
  M5Canvas canvas_{&M5.Display};
  std::uint16_t* frame_pixels_ = nullptr;
  std::uint16_t* region_pixels_ = nullptr;
  std::uint16_t* theme_scene_pixels_ = nullptr;
  std::vector<std::uint8_t> bundled_pet_buffer_;
  std::vector<std::uint8_t> bundled_pet_compressed_buffer_;
  std::vector<std::uint8_t> theme_asset_buffer_;
  String bundled_pet_cached_path_;
  bool bundled_pet_ready_ = false;
  bool theme_scene_cached_ = false;
  bool cached_theme_celebrating_ = false;
  DeskTheme active_theme_ = DeskTheme::Standby;
  DeskTheme cached_theme_ = DeskTheme::Standby;
  bool bundled_storage_suspended_for_camera_ = false;
  AnimationPlayer animation_player_;
  InputController input_{kInputLayout};
  Point last_touch_{};
  bool touch_active_ = false;
  TouchSource touch_source_ = TouchSource::None;
  static constexpr std::size_t kRemotePointerQueueCapacity = 8;
  std::array<RemotePointerEvent, kRemotePointerQueueCapacity> remote_pointer_queue_{};
  std::size_t remote_pointer_queue_head_ = 0;
  std::size_t remote_pointer_queue_size_ = 0;
  Point remote_pointer_point_{};
  Point rendered_remote_pointer_point_{};
  bool remote_pointer_visible_ = false;
  bool remote_pointer_down_ = false;
  bool remote_pointer_input_down_ = false;
  bool remote_pointer_drawn_ = false;
  bool remote_pointer_dirty_ = false;
  std::uint64_t remote_pointer_received_at_ms_ = 0;
  std::uint64_t remote_pointer_rendered_at_ms_ = 0;
  bool task_touch_active_ = false;
  bool voice_touch_active_ = false;
  String voice_touch_mode_;
  bool camera_touch_active_ = false;
  bool page_touch_active_ = false;
  Rect page_touch_bounds_{};
  UiAction page_touch_action_{};
  Point touch_start_{};
  bool touch_moved_ = false;
  bool voice_recording_ = false;
  String voice_mode_;
  bool phone_call_active_ = false;
  bool speech_playback_active_ = false;
  bool standalone_enabled_ = false;
  bool standalone_wifi_connected_ = false;
  String standalone_status_;
  bool camera_busy_ = false;
  std::int16_t task_touch_start_y_ = 0;
  std::int16_t task_scroll_start_pixels_ = 0;
  std::int16_t task_scroll_pixels_ = 0;
  std::int16_t rendered_task_scroll_pixels_ = -1;
  std::uint64_t last_task_scroll_render_at_ms_ = 0;
  bool clipboard_touch_active_ = false;
  std::int16_t clipboard_touch_start_y_ = 0;
  std::int16_t clipboard_scroll_start_pixels_ = 0;
  std::int16_t clipboard_scroll_pixels_ = 0;
  std::int16_t rendered_clipboard_scroll_pixels_ = -1;
  std::uint64_t last_clipboard_scroll_render_at_ms_ = 0;
  std::array<ClipboardThumbnail, 10> clipboard_thumbnails_{};
  std::size_t clipboard_thumbnail_count_ = 0;
  ClipboardThumbnail clipboard_thumbnail_transfer_{};
  std::size_t clipboard_thumbnail_expected_bytes_ = 0;
  bool pairing_touch_latched_ = false;
  std::uint64_t pairing_released_at_ = 0;
  std::uint64_t clock_received_at_ms_ = 0;
  std::uint64_t last_clock_unix_ms_ = 0;
  String pairing_code_;
  String device_id_;
  String setup_code_;
  float look_degrees_ = 0.0F;
  std::uint64_t look_until_ = 0;
  std::uint64_t rendered_fingerprint_ = 0;
  std::uint8_t rendered_pet_frame_index_ = UINT8_MAX;
  std::uint8_t rendered_theme_motion_frame_ = UINT8_MAX;
  std::uint64_t rendered_focus_second_ = UINT64_MAX;
  UiPage page_ = UiPage::Home;
  bool pairing_screen_rendered_ = false;
  bool normal_screen_rendered_ = false;
  String rendered_pairing_code_;
  String rendered_connection_detail_;
};

}  // namespace codex::firmware
