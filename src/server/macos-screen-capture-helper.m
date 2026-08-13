#import <AppKit/AppKit.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

#include <arpa/inet.h>
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <unistd.h>

static const size_t kMaximumFrameBytes = 512U * 1024U;

static BOOL WriteAll(const void *bytes, size_t length) {
  const uint8_t *cursor = bytes;
  while (length > 0) {
    const ssize_t written = write(STDOUT_FILENO, cursor, length);
    if (written > 0) {
      cursor += written;
      length -= (size_t)written;
      continue;
    }
    if (written < 0 && errno == EINTR) continue;
    return NO;
  }
  return YES;
}

static BOOL WritePacket(NSData *data) {
  const uint32_t length = data == nil ? 0 : (uint32_t)data.length;
  const uint32_t encodedLength = htonl(length);
  return WriteAll(&encodedLength, sizeof(encodedLength)) &&
      (data == nil || WriteAll(data.bytes, data.length));
}

static void WriteError(NSString *message) {
  NSData *data = [[NSString stringWithFormat:@"%@\n", message ?: @"屏幕捕获失败"]
      dataUsingEncoding:NSUTF8StringEncoding];
  if (data != nil) write(STDERR_FILENO, data.bytes, data.length);
}

static NSString *DisplayName(CGDirectDisplayID displayID) {
  for (NSScreen *screen in NSScreen.screens) {
    NSNumber *screenNumber = screen.deviceDescription[@"NSScreenNumber"];
    if (screenNumber.unsignedIntValue == displayID) {
      return screen.localizedName ?: [NSString stringWithFormat:@"显示器 %u", displayID];
    }
  }
  return [NSString stringWithFormat:@"显示器 %u", displayID];
}

static NSScreen *ScreenForDisplayID(CGDirectDisplayID displayID) {
  for (NSScreen *screen in NSScreen.screens) {
    NSNumber *screenNumber = screen.deviceDescription[@"NSScreenNumber"];
    if (screenNumber.unsignedIntValue == displayID) return screen;
  }
  return nil;
}

@interface CaptureOutput : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic, strong) CIContext *context;
@property(nonatomic, assign) CGColorSpaceRef colorSpace;
@property(nonatomic, assign) double quality;
@end

static SCStream *activeStream = nil;
static CaptureOutput *activeOutput = nil;
static dispatch_queue_t activeFrameQueue = nil;
static dispatch_source_t activePointerTimer = nil;
@interface PointerShieldPanel : NSPanel
@end

@interface PointerShieldView : NSView
@end

@implementation PointerShieldPanel
- (BOOL)canBecomeKeyWindow {
  return NO;
}
- (BOOL)canBecomeMainWindow {
  return NO;
}
@end

@implementation PointerShieldView
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  (void)event;
  return YES;
}
- (void)mouseDown:(NSEvent *)event {
  (void)event;
}
- (void)mouseUp:(NSEvent *)event {
  (void)event;
}
@end

static PointerShieldPanel *activePointerPanel = nil;
static CFMachPortRef activePointerEventTap = NULL;
static CFRunLoopSourceRef activePointerEventSource = NULL;
static CGRect activePointerQuartzBounds = {{0, 0}, {0, 0}};
static BOOL activePointerButtonCaptured = NO;
static NSInteger activePointerButtons = 0;
static NSInteger activePointerScroll = 0;

@implementation CaptureOutput

- (instancetype)initWithQuality:(double)quality {
  self = [super init];
  if (self) {
    _context = [CIContext contextWithOptions:@{kCIContextUseSoftwareRenderer: @NO}];
    _colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    _quality = quality;
  }
  return self;
}

- (void)dealloc {
  if (_colorSpace != NULL) CGColorSpaceRelease(_colorSpace);
}

- (NSData *)encodeImage:(CIImage *)image quality:(double)quality {
  return [self.context JPEGRepresentationOfImage:image
      colorSpace:self.colorSpace
      options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(quality)}];
}

- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
    ofType:(SCStreamOutputType)type {
  if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sampleBuffer)) return;
  @autoreleasepool {
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
    if (attachments != NULL && CFArrayGetCount(attachments) > 0) {
      NSDictionary *metadata = (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0);
      NSNumber *status = metadata[SCStreamFrameInfoStatus];
      if (status != nil && status.integerValue != SCFrameStatusComplete &&
          status.integerValue != SCFrameStatusStarted) {
        return;
      }
    }
    CVImageBufferRef imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (imageBuffer == NULL) return;
    CIImage *image = [CIImage imageWithCVImageBuffer:imageBuffer];
    NSData *jpeg = [self encodeImage:image quality:self.quality];
    if (jpeg.length > kMaximumFrameBytes) jpeg = [self encodeImage:image quality:0.45];
    if (jpeg.length > kMaximumFrameBytes) jpeg = [self encodeImage:image quality:0.30];
    if (jpeg.length < 4 || jpeg.length > kMaximumFrameBytes || !WritePacket(jpeg)) {
      if (errno == EPIPE) exit(0);
    }
  }
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  WriteError([NSString stringWithFormat:@"屏幕捕获已停止：%@", error.localizedDescription]);
  exit(1);
}

@end

static void ListDisplays(void) {
  NSMutableArray *displays = [NSMutableArray array];
  for (NSScreen *screen in NSScreen.screens) {
    NSNumber *screenNumber = screen.deviceDescription[@"NSScreenNumber"];
    if (screenNumber == nil) continue;
    const CGDirectDisplayID displayID = screenNumber.unsignedIntValue;
    const NSRect bounds = screen.frame;
    [displays addObject:@{
      @"id": [NSString stringWithFormat:@"%u", displayID],
      @"name": DisplayName(displayID),
      @"width": @((NSInteger)llround(NSWidth(bounds))),
      @"height": @((NSInteger)llround(NSHeight(bounds))),
      @"x": @((NSInteger)llround(NSMinX(bounds))),
      @"y": @((NSInteger)llround(NSMinY(bounds))),
    }];
  }
  NSError *jsonError = nil;
  NSData *json = [NSJSONSerialization dataWithJSONObject:@{
    @"type": @"displays",
    @"displays": displays,
  } options:0 error:&jsonError];
  if (json == nil || jsonError != nil || !WriteAll(json.bytes, json.length) ||
      !WriteAll("\n", 1)) {
    WriteError(@"无法输出显示器列表");
    exit(1);
  }
  exit(0);
}

static void CaptureDisplay(
    CGDirectDisplayID displayID,
    size_t width,
    size_t height,
    NSInteger fps,
    double quality) {
  [SCShareableContent getShareableContentExcludingDesktopWindows:NO
      onScreenWindowsOnly:NO
      completionHandler:^(SCShareableContent *content, NSError *error) {
        if (error != nil || content == nil) {
          WriteError([NSString stringWithFormat:@"无法读取屏幕捕获权限：%@",
              error.localizedDescription ?: @"未知错误"]);
          exit(1);
        }
        SCDisplay *selected = nil;
        for (SCDisplay *display in content.displays) {
          if (display.displayID == displayID) {
            selected = display;
            break;
          }
        }
        if (selected == nil) {
          WriteError(@"所选虚拟显示器已不存在");
          exit(1);
        }

        SCContentFilter *filter = [[SCContentFilter alloc]
            initWithDisplay:selected excludingWindows:@[]];
        SCStreamConfiguration *configuration = [[SCStreamConfiguration alloc] init];
        configuration.width = width;
        configuration.height = height;
        configuration.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);
        configuration.pixelFormat = kCVPixelFormatType_32BGRA;
        configuration.queueDepth = 2;
        configuration.scalesToFit = YES;
        if (@available(macOS 14.0, *)) configuration.preservesAspectRatio = YES;
        configuration.showsCursor = YES;
        configuration.capturesAudio = NO;
        configuration.colorSpaceName = kCGColorSpaceSRGB;
        configuration.backgroundColor = CGColorGetConstantColor(kCGColorBlack);

        CaptureOutput *output = [[CaptureOutput alloc] initWithQuality:quality];
        SCStream *stream = [[SCStream alloc]
            initWithFilter:filter configuration:configuration delegate:output];
        NSError *addError = nil;
        dispatch_queue_t frameQueue = dispatch_queue_create(
            "com.codex-desk.screen-capture.frames", DISPATCH_QUEUE_SERIAL);
        if (![stream addStreamOutput:output
                type:SCStreamOutputTypeScreen
                sampleHandlerQueue:frameQueue
                error:&addError]) {
          WriteError([NSString stringWithFormat:@"无法启动屏幕帧输出：%@",
              addError.localizedDescription ?: @"未知错误"]);
          exit(1);
        }
        [stream startCaptureWithCompletionHandler:^(NSError *startError) {
          if (startError != nil) {
            WriteError([NSString stringWithFormat:@"屏幕录制未授权或启动失败：%@",
                startError.localizedDescription]);
            exit(1);
          }
          if (!WritePacket(nil)) exit(0);
        }];
        activeStream = stream;
        activeOutput = output;
        activeFrameQueue = frameQueue;
      }];
}

static BOOL WritePointerMessage(
    NSInteger x,
    NSInteger y,
    NSInteger buttons,
    BOOL inside,
    NSInteger scroll) {
  char message[160];
  const int length = snprintf(
      message,
      sizeof(message),
      "{\"type\":\"pointer\",\"x\":%ld,\"y\":%ld,\"buttons\":%ld,\"inside\":%s,\"scroll\":%ld}\n",
      (long)x,
      (long)y,
      (long)buttons,
      inside ? "true" : "false",
      (long)scroll);
  return length > 0 && (size_t)length < sizeof(message) &&
      WriteAll(message, (size_t)length);
}

static void InstallPointerShield(NSScreen *screen) {
  const NSWindowStyleMask style =
      NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel;
  activePointerPanel = [[PointerShieldPanel alloc]
      initWithContentRect:screen.frame
      styleMask:style
      backing:NSBackingStoreBuffered
      defer:NO
      screen:screen];
  activePointerPanel.opaque = YES;
  activePointerPanel.backgroundColor = NSColor.blackColor;
  activePointerPanel.hasShadow = NO;
  activePointerPanel.hidesOnDeactivate = NO;
  activePointerPanel.worksWhenModal = YES;
  activePointerPanel.becomesKeyOnlyIfNeeded = YES;
  activePointerPanel.movableByWindowBackground = NO;
  activePointerPanel.ignoresMouseEvents = NO;
  activePointerPanel.acceptsMouseMovedEvents = NO;
  activePointerPanel.level = NSStatusWindowLevel;
  activePointerPanel.collectionBehavior =
      NSWindowCollectionBehaviorCanJoinAllSpaces |
      NSWindowCollectionBehaviorStationary |
      NSWindowCollectionBehaviorIgnoresCycle |
      NSWindowCollectionBehaviorFullScreenAuxiliary;
  activePointerPanel.contentView = [[PointerShieldView alloc] initWithFrame:(NSRect){
    .origin = NSZeroPoint,
    .size = screen.frame.size,
  }];
  [activePointerPanel orderFrontRegardless];
}

static CGEventRef FilterPointerClick(
    CGEventTapProxy proxy,
    CGEventType type,
    CGEventRef event,
    void *userInfo) {
  (void)proxy;
  (void)userInfo;
  if (
      type == kCGEventTapDisabledByTimeout ||
      type == kCGEventTapDisabledByUserInput) {
    if (activePointerEventTap != NULL) {
      CGEventTapEnable(activePointerEventTap, true);
    }
    return event;
  }
  const CGPoint location = CGEventGetLocation(event);
  const BOOL inside = CGRectContainsPoint(activePointerQuartzBounds, location) &&
      location.x < CGRectGetMaxX(activePointerQuartzBounds) &&
      location.y < CGRectGetMaxY(activePointerQuartzBounds);
  if (type == kCGEventLeftMouseDown && inside) {
    activePointerButtonCaptured = YES;
    activePointerButtons = 1;
    return NULL;
  }
  if (type == kCGEventLeftMouseUp && activePointerButtonCaptured) {
    activePointerButtonCaptured = NO;
    activePointerButtons = 0;
    return NULL;
  }
  if (type == kCGEventScrollWheel && inside) {
    const int64_t delta = CGEventGetIntegerValueField(
        event, kCGScrollWheelEventDeltaAxis1);
    activePointerScroll = MAX(
        -32,
        MIN(32, activePointerScroll + (NSInteger)delta));
    return NULL;
  }
  return event;
}

static BOOL InstallPointerEventFilter(NSScreen *screen) {
  NSScreen *main = NSScreen.screens.firstObject;
  if (main == nil) return NO;
  activePointerQuartzBounds = CGRectMake(
      NSMinX(screen.frame),
      NSMaxY(main.frame) - NSMaxY(screen.frame),
      NSWidth(screen.frame),
      NSHeight(screen.frame));
  const CGEventMask mask =
      CGEventMaskBit(kCGEventLeftMouseDown) |
      CGEventMaskBit(kCGEventLeftMouseUp) |
      CGEventMaskBit(kCGEventScrollWheel);
  activePointerEventTap = CGEventTapCreate(
      kCGSessionEventTap,
      kCGHeadInsertEventTap,
      kCGEventTapOptionDefault,
      mask,
      FilterPointerClick,
      NULL);
  if (activePointerEventTap == NULL) {
    if (@available(macOS 10.15, *)) CGRequestListenEventAccess();
    return NO;
  }
  activePointerEventSource = CFMachPortCreateRunLoopSource(
      kCFAllocatorDefault, activePointerEventTap, 0);
  if (activePointerEventSource == NULL) return NO;
  CFRunLoopAddSource(
      CFRunLoopGetMain(), activePointerEventSource, kCFRunLoopCommonModes);
  CGEventTapEnable(activePointerEventTap, true);
  return YES;
}

static void MonitorPointer(CGDirectDisplayID displayID, NSInteger fps) {
  NSScreen *screen = ScreenForDisplayID(displayID);
  if (screen == nil) {
    WriteError(@"所选虚拟显示器已不存在");
    exit(1);
  }
  const NSRect bounds = screen.frame;
  if (
      llround(NSWidth(bounds)) != 1280 || llround(NSHeight(bounds)) != 720) {
    WriteError(@"鼠标接入要求所选虚拟显示器为 1280 × 720");
    exit(1);
  }
  InstallPointerShield(screen);
  if (!InstallPointerEventFilter(screen)) {
    WriteError(@"请在 macOS 系统设置的输入监控中允许 Codex Desk 副屏，然后重新连接鼠标");
    exit(1);
  }
  if (!WriteAll("{\"type\":\"ready\"}\n", 17)) exit(0);

  __block NSInteger lastX = 0;
  __block NSInteger lastY = 0;
  __block NSInteger lastButtons = 0;
  __block BOOL lastInside = NO;
  __block BOOL hasLast = NO;
  __block CFAbsoluteTime lastSentAt = 0;
  activePointerTimer = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  const uint64_t interval = NSEC_PER_SEC / (uint64_t)fps;
  dispatch_source_set_timer(
      activePointerTimer,
      dispatch_time(DISPATCH_TIME_NOW, 0),
      interval,
      1U * NSEC_PER_MSEC);
  dispatch_source_set_event_handler(activePointerTimer, ^{
    const NSPoint location = [NSEvent mouseLocation];
    const BOOL inside = NSPointInRect(location, bounds) &&
        location.x < NSMaxX(bounds) && location.y < NSMaxY(bounds);
    NSInteger x = lastX;
    NSInteger y = lastY;
    NSInteger buttons = 0;
    if (!inside) activePointerScroll = 0;
    const NSInteger scroll = inside ? activePointerScroll : 0;
    if (inside) {
      x = (NSInteger)floor(location.x - NSMinX(bounds));
      y = (NSInteger)floor(NSMaxY(bounds) - location.y);
      x = MAX(0, MIN(1279, x));
      y = MAX(0, MIN(719, y));
      buttons = activePointerButtons;
    }
    const CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    const BOOL keepAlive = inside && now - lastSentAt >= 0.25;
    if (
        !hasLast || x != lastX || y != lastY || buttons != lastButtons ||
        inside != lastInside || scroll != 0 || keepAlive) {
      if (!WritePointerMessage(x, y, buttons, inside, scroll)) {
        if (errno == EPIPE) exit(0);
        WriteError(@"无法输出鼠标坐标");
        exit(1);
      }
      lastX = x;
      lastY = y;
      lastButtons = buttons;
      lastInside = inside;
      hasLast = YES;
      lastSentAt = now;
      activePointerScroll = 0;
    }
  });
  dispatch_resume(activePointerTimer);
}

static BOOL ParseUnsigned(const char *text, unsigned long long minimum,
                          unsigned long long maximum, unsigned long long *result) {
  if (text == NULL || *text == '\0') return NO;
  char *end = NULL;
  errno = 0;
  unsigned long long value = strtoull(text, &end, 10);
  if (errno != 0 || end == text || *end != '\0' || value < minimum || value > maximum) return NO;
  *result = value;
  return YES;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    if (argc == 2 && strcmp(argv[1], "--list") == 0) {
      ListDisplays();
    } else if (argc == 4 && strcmp(argv[1], "--pointer") == 0) {
      unsigned long long displayID = 0, fps = 0;
      if (!ParseUnsigned(argv[2], 1, UINT32_MAX, &displayID) ||
          !ParseUnsigned(argv[3], 15, 60, &fps)) {
        WriteError(@"鼠标接入参数无效");
        return 2;
      }
      MonitorPointer((CGDirectDisplayID)displayID, (NSInteger)fps);
    } else if (argc == 7 && strcmp(argv[1], "--capture") == 0) {
      unsigned long long displayID = 0, width = 0, height = 0, fps = 0;
      char *qualityEnd = NULL;
      errno = 0;
      double quality = strtod(argv[6], &qualityEnd);
      if (!ParseUnsigned(argv[2], 1, UINT32_MAX, &displayID) ||
          !ParseUnsigned(argv[3], 1280, 1280, &width) ||
          !ParseUnsigned(argv[4], 720, 720, &height) ||
          !ParseUnsigned(argv[5], 5, 30, &fps) || errno != 0 ||
          qualityEnd == argv[6] || *qualityEnd != '\0' || quality < 0.30 || quality > 0.85) {
        WriteError(@"屏幕捕获参数无效");
        return 2;
      }
      CaptureDisplay((CGDirectDisplayID)displayID, (size_t)width, (size_t)height,
          (NSInteger)fps, quality);
    } else {
      WriteError(@"用法：--list、--pointer DISPLAY_ID FPS 或 --capture DISPLAY_ID 1280 720 FPS QUALITY");
      return 2;
    }
    [NSApp run];
  }
  return 0;
}
