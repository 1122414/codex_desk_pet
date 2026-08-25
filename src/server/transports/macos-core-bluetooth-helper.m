#import <CoreBluetooth/CoreBluetooth.h>
#import <CoreLocation/CoreLocation.h>
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#include <errno.h>
#include <dlfcn.h>
#include <signal.h>
#include <spawn.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const char *MediaRemotePath =
    "/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote";
static const NSUInteger WriteWithoutResponseBurst = 4;
static const int64_t WriteWithoutResponsePauseNanoseconds = 12 * NSEC_PER_MSEC;

static volatile sig_atomic_t SupervisedChildPid = -1;
static volatile sig_atomic_t PendingSignal = 0;

static void ForceSupervisedChildExit(int signalNumber) {
  (void)signalNumber;
  if (SupervisedChildPid > 0) kill(SupervisedChildPid, SIGKILL);
}

static void ForwardSignal(int signalNumber) {
  PendingSignal = signalNumber;
  if (SupervisedChildPid > 0) {
    kill(SupervisedChildPid, signalNumber);
    alarm(3);
  }
}

static int SuperviseBridge(const char *nodePath, const char *entryPath) {
  struct sigaction action = {};
  action.sa_handler = ForwardSignal;
  sigemptyset(&action.sa_mask);
  struct sigaction forceAction = {};
  forceAction.sa_handler = ForceSupervisedChildExit;
  sigemptyset(&forceAction.sa_mask);
  if (sigaction(SIGINT, &action, NULL) != 0 ||
      sigaction(SIGTERM, &action, NULL) != 0 ||
      sigaction(SIGHUP, &action, NULL) != 0 ||
      sigaction(SIGALRM, &forceAction, NULL) != 0) {
    fprintf(stderr, "Codex Desk signal setup failed: %s\n", strerror(errno));
    return EXIT_FAILURE;
  }

  pid_t child = -1;
  char *const arguments[] = {
    (char *)nodePath,
    (char *)entryPath,
    NULL,
  };
  const int spawnResult =
      posix_spawn(&child, nodePath, NULL, NULL, arguments, environ);
  if (spawnResult != 0) {
    fprintf(stderr, "Codex Desk Bridge launch failed: %s\n", strerror(spawnResult));
    return EXIT_FAILURE;
  }
  SupervisedChildPid = child;
  if (PendingSignal != 0) kill(child, PendingSignal);

  int status = 0;
  while (waitpid(child, &status, 0) < 0) {
    if (errno == EINTR) continue;
    fprintf(stderr, "Codex Desk Bridge wait failed: %s\n", strerror(errno));
    return EXIT_FAILURE;
  }
  SupervisedChildPid = -1;
  alarm(0);
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return EXIT_FAILURE;
}

static CBUUID *ServiceUUID(void) {
  return [CBUUID UUIDWithString:@"7C4B1000-8F3A-4D6B-9C2E-4F5A6B7C8D90"];
}

static CBUUID *ReceiveUUID(void) {
  return [CBUUID UUIDWithString:@"7C4B1001-8F3A-4D6B-9C2E-4F5A6B7C8D90"];
}

static CBUUID *TransmitUUID(void) {
  return [CBUUID UUIDWithString:@"7C4B1002-8F3A-4D6B-9C2E-4F5A6B7C8D90"];
}

static void Emit(NSDictionary<NSString *, id> *payload) {
  if (![NSJSONSerialization isValidJSONObject:payload]) return;
  NSError *error = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&error];
  if (data == nil || error != nil) return;
  NSMutableData *line = [data mutableCopy];
  const uint8_t newline = '\n';
  [line appendBytes:&newline length:1];
  [[NSFileHandle fileHandleWithStandardOutput] writeData:line];
}

typedef void (*MediaRemoteGetNowPlayingInfo)(
    dispatch_queue_t queue,
    void (^completion)(CFDictionaryRef information));
typedef void (*MediaRemoteGetIsPlaying)(
    dispatch_queue_t queue,
    void (^completion)(Boolean isPlaying));
static NSString *MediaText(
    NSDictionary<NSString *, id> *information,
    void *handle,
    const char *symbol) {
  CFStringRef *key = dlsym(handle, symbol);
  if (key == NULL || *key == NULL) return @"";
  id value = information[(__bridge NSString *)*key];
  return [value isKindOfClass:NSString.class] ? value : @"";
}

static NSNumber *MediaNumber(
    NSDictionary<NSString *, id> *information,
    void *handle,
    const char *symbol) {
  CFStringRef *key = dlsym(handle, symbol);
  if (key == NULL || *key == NULL) return @0;
  id value = information[(__bridge NSString *)*key];
  return [value isKindOfClass:NSNumber.class] ? value : @0;
}

static int ReadNowPlaying(void) {
  void *handle = dlopen(MediaRemotePath, RTLD_LAZY | RTLD_LOCAL);
  if (handle == NULL) {
    Emit(@{@"type" : @"media-error", @"message" : @"macOS 媒体服务不可用"});
    return EXIT_FAILURE;
  }
  MediaRemoteGetNowPlayingInfo getInfo =
      dlsym(handle, "MRMediaRemoteGetNowPlayingInfo");
  MediaRemoteGetIsPlaying getIsPlaying =
      dlsym(handle, "MRMediaRemoteGetNowPlayingApplicationIsPlaying");
  if (getInfo == NULL || getIsPlaying == NULL) {
    dlclose(handle);
    Emit(@{@"type" : @"media-error", @"message" : @"macOS 媒体接口不兼容"});
    return EXIT_FAILURE;
  }

  __block NSDictionary<NSString *, id> *information = @{};
  __block BOOL playing = NO;
  dispatch_group_t group = dispatch_group_create();
  dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  dispatch_group_enter(group);
  getInfo(queue, ^(CFDictionaryRef value) {
    if (value != NULL) information = [(__bridge NSDictionary *)value copy];
    dispatch_group_leave(group);
  });
  dispatch_group_enter(group);
  getIsPlaying(queue, ^(Boolean value) {
    playing = value;
    dispatch_group_leave(group);
  });
  const long waitResult = dispatch_group_wait(
      group,
      dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)));
  if (waitResult != 0) {
    dlclose(handle);
    Emit(@{@"type" : @"media-error", @"message" : @"读取 Mac 播放状态超时"});
    return EXIT_FAILURE;
  }

  NSString *title = MediaText(
      information, handle, "kMRMediaRemoteNowPlayingInfoTitle");
  NSString *status = title.length == 0 ? @"idle" : playing ? @"playing" : @"paused";
  Emit(@{
    @"type" : @"media",
    @"status" : status,
    @"title" : title,
    @"artist" : MediaText(
        information, handle, "kMRMediaRemoteNowPlayingInfoArtist"),
    @"album" : MediaText(
        information, handle, "kMRMediaRemoteNowPlayingInfoAlbum"),
    @"durationSeconds" : MediaNumber(
        information, handle, "kMRMediaRemoteNowPlayingInfoDuration"),
    @"elapsedSeconds" : MediaNumber(
        information, handle, "kMRMediaRemoteNowPlayingInfoElapsedTime"),
    @"playbackRate" : MediaNumber(
        information, handle, "kMRMediaRemoteNowPlayingInfoPlaybackRate"),
    @"bundleId" : @"",
  });
  dlclose(handle);
  return EXIT_SUCCESS;
}

static int SendMediaCommand(NSString *action) {
  NSDictionary<NSString *, NSNumber *> *keyCommands = @{
    @"play" : @16,
    @"pause" : @16,
    @"play-pause" : @16,
    @"next" : @17,
    @"previous" : @18,
  };
  NSNumber *key = keyCommands[action];
  if (key == nil) return EXIT_FAILURE;
  const NSInteger keyCode = key.integerValue;
  NSEvent *down = [NSEvent otherEventWithType:NSEventTypeSystemDefined
      location:NSZeroPoint
      modifierFlags:(NSEventModifierFlags)0xa00
      timestamp:0
      windowNumber:0
      context:nil
      subtype:8
      data1:(keyCode << 16) | (0xa << 8)
      data2:-1];
  NSEvent *up = [NSEvent otherEventWithType:NSEventTypeSystemDefined
      location:NSZeroPoint
      modifierFlags:(NSEventModifierFlags)0xb00
      timestamp:0
      windowNumber:0
      context:nil
      subtype:8
      data1:(keyCode << 16) | (0xb << 8)
      data2:-1];
  if (down.CGEvent == NULL || up.CGEvent == NULL) return EXIT_FAILURE;
  CGEventPost(kCGHIDEventTap, down.CGEvent);
  usleep(80 * 1000);
  CGEventPost(kCGHIDEventTap, up.CGEvent);
  Emit(@{
    @"type" : @"media-command",
    @"action" : action,
    @"method" : @"system-key",
    @"ok" : @YES,
  });
  return EXIT_SUCCESS;
}

@interface CodexBluetoothBridge : NSObject <CBCentralManagerDelegate, CBPeripheralDelegate>
@property(nonatomic, strong) CBCentralManager *central;
@property(nonatomic, strong, nullable) CBPeripheral *peripheral;
@property(nonatomic, strong, nullable) CBCharacteristic *receiveCharacteristic;
@property(nonatomic, strong, nullable) CBCharacteristic *transmitCharacteristic;
@property(nonatomic, strong) NSMutableArray<NSDictionary<NSString *, id> *> *pendingWrites;
@property(nonatomic, strong) NSMutableData *inputBuffer;
@property(nonatomic) BOOL writeInFlight;
@property(nonatomic) BOOL writeWithoutResponsePacing;
@property(nonatomic) BOOL shuttingDown;
@end

@implementation CodexBluetoothBridge

- (instancetype)init {
  self = [super init];
  if (self == nil) return nil;
  _pendingWrites = [NSMutableArray array];
  _inputBuffer = [NSMutableData data];
  _central = [[CBCentralManager alloc] initWithDelegate:self
                                                  queue:dispatch_get_main_queue()];
  __weak CodexBluetoothBridge *weakSelf = self;
  [NSFileHandle fileHandleWithStandardInput].readabilityHandler =
      ^(NSFileHandle *handle) {
        NSData *data = handle.availableData;
        dispatch_async(dispatch_get_main_queue(), ^{
          [weakSelf acceptInput:data];
        });
      };
  return self;
}

- (void)centralManagerDidUpdateState:(CBCentralManager *)central {
  NSString *state = @"unknown";
  switch (central.state) {
    case CBManagerStatePoweredOn:
      state = @"poweredOn";
      break;
    case CBManagerStatePoweredOff:
      state = @"poweredOff";
      break;
    case CBManagerStateUnauthorized:
      state = @"unauthorized";
      break;
    case CBManagerStateUnsupported:
      state = @"unsupported";
      break;
    case CBManagerStateResetting:
      state = @"resetting";
      break;
    case CBManagerStateUnknown:
      break;
  }
  Emit(@{@"type" : @"state", @"state" : state});
  if (central.state == CBManagerStatePoweredOn) [self startScanning];
}

- (void)centralManager:(CBCentralManager *)central
    didDiscoverPeripheral:(CBPeripheral *)peripheral
        advertisementData:(NSDictionary<NSString *, id> *)advertisementData
                     RSSI:(NSNumber *)RSSI {
  if (self.peripheral != nil || self.shuttingDown) return;
  self.peripheral = peripheral;
  peripheral.delegate = self;
  [central stopScan];
  Emit(@{
    @"type" : @"discovered",
    @"id" : peripheral.identifier.UUIDString,
    @"name" : peripheral.name ?: @"Codex Pet",
    @"rssi" : RSSI,
  });
  // The Bridge performs its own reconnect. A system disconnect notification
  // makes every transient BLE retry play the macOS alert sound.
  [central connectPeripheral:peripheral options:nil];
}

- (void)centralManager:(CBCentralManager *)central
    didConnectPeripheral:(CBPeripheral *)peripheral {
  [peripheral discoverServices:@[ ServiceUUID() ]];
}

- (void)centralManager:(CBCentralManager *)central
    didFailToConnectPeripheral:(CBPeripheral *)peripheral
                         error:(NSError *)error {
  Emit(@{
    @"type" : @"diagnostic",
    @"message" : [NSString
        stringWithFormat:@"BLE connection failed: %@",
                         error.localizedDescription ?: @"unknown error"],
  });
  [self resetConnection];
}

- (void)centralManager:(CBCentralManager *)central
    didDisconnectPeripheral:(CBPeripheral *)peripheral
                      error:(NSError *)error {
  Emit(@{
    @"type" : @"disconnected",
    @"id" : peripheral.identifier.UUIDString,
    @"reason" : error.localizedDescription ?: @"disconnected",
  });
  [self resetConnection];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didDiscoverServices:(NSError *)error {
  if (error != nil) {
    [self failConnection:[NSString
                             stringWithFormat:@"BLE service discovery failed: %@",
                                              error.localizedDescription]];
    return;
  }
  CBService *target = nil;
  for (CBService *service in peripheral.services) {
    if ([service.UUID isEqual:ServiceUUID()]) {
      target = service;
      break;
    }
  }
  if (target == nil) {
    [self failConnection:@"Codex Pet BLE service is missing"];
    return;
  }
  [peripheral discoverCharacteristics:@[ ReceiveUUID(), TransmitUUID() ]
                            forService:target];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didDiscoverCharacteristicsForService:(CBService *)service
                                   error:(NSError *)error {
  if (error != nil) {
    [self failConnection:[NSString
                             stringWithFormat:@"BLE characteristic discovery failed: %@",
                                              error.localizedDescription]];
    return;
  }
  for (CBCharacteristic *characteristic in service.characteristics) {
    if ([characteristic.UUID isEqual:ReceiveUUID()]) {
      self.receiveCharacteristic = characteristic;
    } else if ([characteristic.UUID isEqual:TransmitUUID()]) {
      self.transmitCharacteristic = characteristic;
    }
  }
  if (self.receiveCharacteristic == nil || self.transmitCharacteristic == nil) {
    [self failConnection:@"Codex Pet BLE characteristics are incomplete"];
    return;
  }
  [peripheral setNotifyValue:YES forCharacteristic:self.transmitCharacteristic];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateNotificationStateForCharacteristic:(CBCharacteristic *)characteristic
                                          error:(NSError *)error {
  if (error != nil) {
    [self failConnection:[NSString
                             stringWithFormat:@"BLE notification setup failed: %@",
                                              error.localizedDescription]];
    return;
  }
  if (![characteristic.UUID isEqual:TransmitUUID()] || !characteristic.isNotifying) return;
  const BOOL supportsWriteWithoutResponse =
      (self.receiveCharacteristic.properties & CBCharacteristicPropertyWriteWithoutResponse) != 0;
  const CBCharacteristicWriteType writeType = supportsWriteWithoutResponse
      ? CBCharacteristicWriteWithoutResponse
      : CBCharacteristicWriteWithResponse;
  Emit(@{
    @"type" : @"connected",
    @"id" : peripheral.identifier.UUIDString,
    @"name" : peripheral.name ?: @"Codex Pet",
    @"maximumWriteBytes" :
        @([peripheral maximumWriteValueLengthForType:writeType]),
    @"writeMode" : supportsWriteWithoutResponse ? @"hybrid" : @"with-response",
  });
  [self pumpWrites];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateValueForCharacteristic:(CBCharacteristic *)characteristic
                              error:(NSError *)error {
  if (error != nil) {
    Emit(@{
      @"type" : @"diagnostic",
      @"message" : [NSString
          stringWithFormat:@"BLE notification failed: %@", error.localizedDescription],
    });
    return;
  }
  if (![characteristic.UUID isEqual:TransmitUUID()] || characteristic.value == nil) return;
  Emit(@{
    @"type" : @"fragment",
    @"data" : [characteristic.value base64EncodedStringWithOptions:0],
  });
}

- (void)peripheral:(CBPeripheral *)peripheral
    didWriteValueForCharacteristic:(CBCharacteristic *)characteristic
                             error:(NSError *)error {
  self.writeInFlight = NO;
  if (error != nil) {
    Emit(@{
      @"type" : @"diagnostic",
      @"message" :
          [NSString stringWithFormat:@"BLE write failed: %@", error.localizedDescription],
    });
  }
  [self pumpWrites];
}

- (void)peripheralIsReadyToSendWriteWithoutResponse:(CBPeripheral *)peripheral {
  if (peripheral != self.peripheral) return;
  [self pumpWrites];
}

- (void)startScanning {
  if (self.central.state != CBManagerStatePoweredOn ||
      self.peripheral != nil ||
      self.shuttingDown) {
    return;
  }
  [self.central scanForPeripheralsWithServices:@[ ServiceUUID() ]
                                      options:@{CBCentralManagerScanOptionAllowDuplicatesKey : @NO}];
}

- (void)acceptInput:(NSData *)data {
  if (data.length == 0) {
    [self shutdown];
    return;
  }
  [self.inputBuffer appendData:data];
  while (true) {
    const void *bytes = self.inputBuffer.bytes;
    const void *newline = memchr(bytes, '\n', self.inputBuffer.length);
    if (newline == NULL) return;
    const NSUInteger lineLength =
        (const uint8_t *)newline - (const uint8_t *)bytes;
    NSData *line = [self.inputBuffer subdataWithRange:NSMakeRange(0, lineLength)];
    [self.inputBuffer
        replaceBytesInRange:NSMakeRange(0, lineLength + 1)
                  withBytes:NULL
                     length:0];
    if (line.length == 0) continue;
    NSError *error = nil;
    NSDictionary<NSString *, id> *value =
        [NSJSONSerialization JSONObjectWithData:line options:0 error:&error];
    NSString *type = [value isKindOfClass:NSDictionary.class] ? value[@"type"] : nil;
    if (![type isKindOfClass:NSString.class]) continue;
    if ([type isEqualToString:@"write"]) {
      NSString *encoded = value[@"data"];
      NSData *fragment = [encoded isKindOfClass:NSString.class]
          ? [[NSData alloc] initWithBase64EncodedString:encoded options:0]
          : nil;
      if (fragment.length == 0 || fragment.length > 512) {
        Emit(@{@"type" : @"diagnostic", @"message" : @"BLE write payload is invalid"});
        continue;
      }
      NSString *writeMode = [value[@"writeMode"] isKindOfClass:NSString.class]
          ? value[@"writeMode"]
          : @"with-response";
      [self.pendingWrites addObject:@{
        @"data" : fragment,
        @"withoutResponse" : @([writeMode isEqualToString:@"without-response"]),
      }];
      [self pumpWrites];
    } else if ([type isEqualToString:@"disconnect"]) {
      if (self.peripheral != nil) {
        [self.central cancelPeripheralConnection:self.peripheral];
      }
    } else if ([type isEqualToString:@"close"]) {
      [self shutdown];
    }
  }
}

- (void)pumpWrites {
  if (self.writeInFlight ||
      self.writeWithoutResponsePacing ||
      self.pendingWrites.count == 0 ||
      self.peripheral.state != CBPeripheralStateConnected ||
      self.receiveCharacteristic == nil) {
    return;
  }

  NSDictionary<NSString *, id> *entry = self.pendingWrites.firstObject;
  const BOOL supportsWriteWithoutResponse =
      (self.receiveCharacteristic.properties & CBCharacteristicPropertyWriteWithoutResponse) != 0;
  const BOOL useWriteWithoutResponse =
      supportsWriteWithoutResponse && [entry[@"withoutResponse"] boolValue];
  if (useWriteWithoutResponse) {
    const NSUInteger maximum = [self.peripheral
        maximumWriteValueLengthForType:CBCharacteristicWriteWithoutResponse];
    NSUInteger writes = 0;
    while (self.pendingWrites.count > 0 &&
           self.peripheral.canSendWriteWithoutResponse &&
           writes < WriteWithoutResponseBurst) {
      entry = self.pendingWrites.firstObject;
      if (![entry[@"withoutResponse"] boolValue]) break;
      NSData *fragment = entry[@"data"];
      [self.pendingWrites removeObjectAtIndex:0];
      if (fragment.length > maximum) {
        Emit(@{
          @"type" : @"diagnostic",
          @"message" : @"BLE fragment exceeds negotiated write size",
        });
        continue;
      }
      [self.peripheral writeValue:fragment
                forCharacteristic:self.receiveCharacteristic
                             type:CBCharacteristicWriteWithoutResponse];
      writes += 1;
    }
    self.writeWithoutResponsePacing = YES;
    __weak CodexBluetoothBridge *weakSelf = self;
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, WriteWithoutResponsePauseNanoseconds),
        dispatch_get_main_queue(),
        ^{
          weakSelf.writeWithoutResponsePacing = NO;
          [weakSelf pumpWrites];
        });
    return;
  }

  NSData *fragment = entry[@"data"];
  [self.pendingWrites removeObjectAtIndex:0];
  const NSUInteger maximum =
      [self.peripheral maximumWriteValueLengthForType:CBCharacteristicWriteWithResponse];
  if (fragment.length > maximum) {
    Emit(@{
      @"type" : @"diagnostic",
      @"message" : @"BLE fragment exceeds negotiated write size",
    });
    [self pumpWrites];
    return;
  }
  self.writeInFlight = YES;
  [self.peripheral writeValue:fragment
            forCharacteristic:self.receiveCharacteristic
                         type:CBCharacteristicWriteWithResponse];
}

- (void)failConnection:(NSString *)message {
  Emit(@{@"type" : @"diagnostic", @"message" : message});
  if (self.peripheral != nil) {
    [self.central cancelPeripheralConnection:self.peripheral];
  } else {
    [self resetConnection];
  }
}

- (void)resetConnection {
  self.peripheral = nil;
  self.receiveCharacteristic = nil;
  self.transmitCharacteristic = nil;
  [self.pendingWrites removeAllObjects];
  self.writeInFlight = NO;
  self.writeWithoutResponsePacing = NO;
  if (self.shuttingDown) return;
  dispatch_after(
      dispatch_time(DISPATCH_TIME_NOW, (int64_t)(NSEC_PER_SEC)),
      dispatch_get_main_queue(),
      ^{
        [self startScanning];
      });
}

- (void)shutdown {
  if (self.shuttingDown) return;
  self.shuttingDown = YES;
  [NSFileHandle fileHandleWithStandardInput].readabilityHandler = nil;
  [self.central stopScan];
  if (self.peripheral != nil) {
    [self.central cancelPeripheralConnection:self.peripheral];
  }
  Emit(@{@"type" : @"closed"});
  fflush(stdout);
  exit(EXIT_SUCCESS);
}

@end

@interface CodexLocationReader : NSObject <CLLocationManagerDelegate>
@property(nonatomic, strong) CLLocationManager *manager;
@property(nonatomic, strong) CLGeocoder *geocoder;
@property(nonatomic) BOOL completed;
@end

@implementation CodexLocationReader

- (void)start {
  if (![CLLocationManager locationServicesEnabled]) {
    [self finishWithMessage:@"Mac 定位服务未开启" exitCode:EXIT_FAILURE];
    return;
  }
  self.manager = [[CLLocationManager alloc] init];
  self.manager.delegate = self;
  self.manager.desiredAccuracy = kCLLocationAccuracyKilometer;
  dispatch_after(
      dispatch_time(DISPATCH_TIME_NOW, (int64_t)(25 * NSEC_PER_SEC)),
      dispatch_get_main_queue(),
      ^{
        if (!self.completed) {
          [self finishWithMessage:@"等待 Mac 定位授权或定位结果超时" exitCode:EXIT_FAILURE];
        }
      });
  [self continueForAuthorization:self.manager.authorizationStatus];
}

- (void)continueForAuthorization:(CLAuthorizationStatus)status {
  if (self.completed) return;
  if (status == kCLAuthorizationStatusNotDetermined) {
    [self.manager requestWhenInUseAuthorization];
  } else if (status == kCLAuthorizationStatusAuthorized) {
    [self.manager requestLocation];
  } else if (status == kCLAuthorizationStatusDenied) {
    [self finishWithMessage:@"Mac 定位权限未授权，请在系统设置的隐私与安全性中允许 Codex Desk Bridge 使用定位"
                   exitCode:EXIT_FAILURE];
  } else if (status == kCLAuthorizationStatusRestricted) {
    [self finishWithMessage:@"Mac 定位权限受到系统限制" exitCode:EXIT_FAILURE];
  }
}

- (void)locationManagerDidChangeAuthorization:(CLLocationManager *)manager {
  [self continueForAuthorization:manager.authorizationStatus];
}

- (void)locationManager:(CLLocationManager *)manager
    didChangeAuthorizationStatus:(CLAuthorizationStatus)status {
  [self continueForAuthorization:status];
}

- (void)locationManager:(CLLocationManager *)manager
     didUpdateLocations:(NSArray<CLLocation *> *)locations {
  if (self.completed || self.geocoder != nil) return;
  CLLocation *location = locations.lastObject;
  CLLocationCoordinate2D coordinate = location.coordinate;
  if (location == nil || !CLLocationCoordinate2DIsValid(coordinate)) {
    [self finishWithMessage:@"Mac 没有返回有效位置" exitCode:EXIT_FAILURE];
    return;
  }
  [self.manager stopUpdatingLocation];
  self.geocoder = [[CLGeocoder alloc] init];
  NSLocale *locale = [[NSLocale alloc] initWithLocaleIdentifier:@"zh_CN"];
  [self.geocoder
      reverseGeocodeLocation:location
      preferredLocale:locale
      completionHandler:^(NSArray<CLPlacemark *> *placemarks, NSError *error) {
        if (self.completed) return;
        CLPlacemark *placemark = placemarks.firstObject;
        NSString *label = [self locationLabelForPlacemark:placemark];
        [self finishWithCoordinate:coordinate locationLabel:label];
      }];
  dispatch_after(
      dispatch_time(DISPATCH_TIME_NOW, (int64_t)(8 * NSEC_PER_SEC)),
      dispatch_get_main_queue(),
      ^{
        if (!self.completed) {
          [self.geocoder cancelGeocode];
          [self finishWithCoordinate:coordinate locationLabel:@"当前位置"];
        }
      });
}

- (void)locationManager:(CLLocationManager *)manager didFailWithError:(NSError *)error {
  NSString *message = error.code == kCLErrorDenied
      ? @"Mac 定位权限未授权，请在系统设置的隐私与安全性中允许 Codex Desk Bridge 使用定位"
      : [NSString stringWithFormat:@"Mac 定位失败：%@", error.localizedDescription ?: @"未知错误"];
  [self finishWithMessage:message exitCode:EXIT_FAILURE];
}

- (void)finishWithMessage:(NSString *)message exitCode:(int)exitCode {
  if (self.completed) return;
  self.completed = YES;
  [self.manager stopUpdatingLocation];
  [self.geocoder cancelGeocode];
  Emit(@{@"type" : @"location-error", @"message" : message ?: @"Mac 定位失败"});
  fflush(stdout);
  exit(exitCode);
}

- (NSString *)normalizedPlacemarkValue:(NSString *)value {
  if (value == nil) return @"";
  return [value stringByTrimmingCharactersInSet:
      [NSCharacterSet whitespaceAndNewlineCharacterSet]];
}

- (NSString *)locationLabelForPlacemark:(CLPlacemark *)placemark {
  if (placemark == nil) return @"当前位置";
  NSString *city = [self normalizedPlacemarkValue:placemark.locality];
  NSString *district = [self normalizedPlacemarkValue:placemark.subLocality];
  NSString *subAdministrative =
      [self normalizedPlacemarkValue:placemark.subAdministrativeArea];
  if (city.length == 0) {
    city = subAdministrative;
  } else if (district.length == 0 &&
             subAdministrative.length > 0 &&
             ![subAdministrative isEqualToString:city]) {
    district = subAdministrative;
  }
  if ([district isEqualToString:city]) district = @"";
  if (city.length > 0 && district.length > 0) {
    return [NSString stringWithFormat:@"%@·%@", city, district];
  }
  if (city.length > 0) return city;
  if (district.length > 0) return district;
  NSString *administrative =
      [self normalizedPlacemarkValue:placemark.administrativeArea];
  if (administrative.length > 0) return administrative;
  NSString *country = [self normalizedPlacemarkValue:placemark.country];
  if (country.length > 0) return country;
  return @"当前位置";
}

- (void)finishWithCoordinate:(CLLocationCoordinate2D)coordinate
                locationLabel:(NSString *)locationLabel {
  if (self.completed) return;
  self.completed = YES;
  [self.manager stopUpdatingLocation];
  Emit(@{
    @"type" : @"location",
    @"locationLabel" : locationLabel ?: @"当前位置",
    @"latitude" : @(coordinate.latitude),
    @"longitude" : @(coordinate.longitude),
  });
  fflush(stdout);
  exit(EXIT_SUCCESS);
}

@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 4 && strcmp(argv[1], "--supervise") == 0) {
      return SuperviseBridge(argv[2], argv[3]);
    }
    if (argc == 2 && strcmp(argv[1], "--location") == 0) {
      CodexLocationReader *reader = [[CodexLocationReader alloc] init];
      if (reader == nil) return EXIT_FAILURE;
      [reader start];
      [[NSRunLoop mainRunLoop] run];
      return EXIT_SUCCESS;
    }
    if (argc == 2 && strcmp(argv[1], "--media") == 0) {
      return ReadNowPlaying();
    }
    if (argc == 3 && strcmp(argv[1], "--media-command") == 0) {
      return SendMediaCommand([NSString stringWithUTF8String:argv[2]]);
    }
    if (argc != 1) {
      fprintf(stderr, "Codex Desk Bridge helper arguments are invalid\n");
      return EXIT_FAILURE;
    }
    CodexBluetoothBridge *bridge = [[CodexBluetoothBridge alloc] init];
    if (bridge == nil) return EXIT_FAILURE;
    [[NSRunLoop mainRunLoop] run];
  }
  return EXIT_SUCCESS;
}
