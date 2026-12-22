// Native macOS TCC & UserNotifications Node-API v8 bridge for TideHand.
// Compiled directly via Apple clang++ as a Universal 2 (arm64 + x86_64) addon without node-gyp.

#define NAPI_VERSION 8
#include <node_api.h>

#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/errno.h>
#include <unistd.h>

#include <atomic>
#include <memory>
#include <mutex>
#include <string>

#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <Cocoa/Cocoa.h>
#import <Contacts/Contacts.h>
#import <CoreGraphics/CoreGraphics.h>
#import <EventKit/EventKit.h>
#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <UserNotifications/UserNotifications.h>

namespace {

napi_value MakeString(napi_env env, const char* value) {
  napi_value result = nullptr;
  napi_create_string_utf8(env, value ? value : "", NAPI_AUTO_LENGTH, &result);
  return result;
}

napi_value MakeBool(napi_env env, bool value) {
  napi_value result = nullptr;
  napi_get_boolean(env, value, &result);
  return result;
}

bool ReadStringArg(napi_env env, napi_callback_info info, size_t index, std::string& out) {
  size_t argc = index + 1;
  napi_value args[4];
  if (argc > 4) return false;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc <= index) {
    return false;
  }
  napi_valuetype valueType = napi_undefined;
  if (napi_typeof(env, args[index], &valueType) != napi_ok || valueType != napi_string) {
    return false;
  }
  size_t len = 0;
  if (napi_get_value_string_utf8(env, args[index], nullptr, 0, &len) != napi_ok) {
    return false;
  }
  out.resize(len);
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, args[index], out.data(), len + 1, &copied) != napi_ok) {
    return false;
  }
  out.resize(copied);
  return true;
}

// Single-shot async string resolver bridging ObjC/GCD completion callbacks back onto the JS thread.
// Managed via std::shared_ptr + env cleanup hook + atomic closed flag so late GCD callbacks during
// Electron shutdown (e.g. open LAContext or TCC sheets) are cleanly ignored with zero UAF.
struct AsyncStringContext {
  napi_deferred deferred = nullptr;
  napi_threadsafe_function tsfn = nullptr;
  std::mutex mu;
  std::atomic<bool> closed{false};
  std::atomic_flag completed = ATOMIC_FLAG_INIT;
  bool cleanupHookRegistered = false;
  std::shared_ptr<AsyncStringContext>* cleanupHookArg = nullptr;
  void (^onEnvCleanup)() = nil;
};

void FinalizeAsyncStringContext(napi_env /*env*/, void* /*finalizeData*/, void* rawCtx) {
  auto* holder = static_cast<std::shared_ptr<AsyncStringContext>*>(rawCtx);
  delete holder;
}

void OnAsyncStringEnvCleanup(void* rawArg) {
  auto* holder = static_cast<std::shared_ptr<AsyncStringContext>*>(rawArg);
  if (!holder) return;
  std::shared_ptr<AsyncStringContext> ctx = *holder;
  delete holder;
  if (!ctx) return;

  void (^cleanupBlock)() = nil;
  napi_threadsafe_function tsfnToAbort = nullptr;
  {
    std::lock_guard<std::mutex> lock(ctx->mu);
    ctx->cleanupHookArg = nullptr;
    ctx->cleanupHookRegistered = false;
    ctx->closed.store(true, std::memory_order_release);
    ctx->deferred = nullptr;
    tsfnToAbort = ctx->tsfn;
    ctx->tsfn = nullptr;
    cleanupBlock = ctx->onEnvCleanup;
    ctx->onEnvCleanup = nil;
  }
  if (cleanupBlock != nil) {
    @autoreleasepool {
      @try {
        cleanupBlock();
      } @catch (NSException* /*e*/) {
        // Ignore cleanup exceptions during shutdown.
      }
    }
  }
  if (tsfnToAbort != nullptr) {
    napi_release_threadsafe_function(tsfnToAbort, napi_tsfn_abort);
  }
}

void ResolveStringOnJsThread(napi_env env, napi_value /*jsCb*/, void* rawCtx, void* rawData) {
  auto* holder = static_cast<std::shared_ptr<AsyncStringContext>*>(rawCtx);
  auto* payload = static_cast<std::string*>(rawData);
  std::shared_ptr<AsyncStringContext> ctx = holder ? *holder : nullptr;
  void (^cleanupBlock)() = nil;
  napi_threadsafe_function tsfnToRelease = nullptr;
  if (ctx) {
    std::lock_guard<std::mutex> lock(ctx->mu);
    if (ctx->cleanupHookRegistered && env != nullptr && ctx->cleanupHookArg != nullptr) {
      napi_remove_env_cleanup_hook(env, OnAsyncStringEnvCleanup, ctx->cleanupHookArg);
      delete ctx->cleanupHookArg;
      ctx->cleanupHookArg = nullptr;
      ctx->cleanupHookRegistered = false;
    }
    cleanupBlock = ctx->onEnvCleanup;
    ctx->onEnvCleanup = nil;
    ctx->closed.store(true, std::memory_order_release);
    if (env != nullptr && ctx->deferred != nullptr) {
      napi_resolve_deferred(env, ctx->deferred, MakeString(env, payload ? payload->c_str() : "unsupported"));
      ctx->deferred = nullptr;
    }
    tsfnToRelease = ctx->tsfn;
    ctx->tsfn = nullptr;
  }
  (void)cleanupBlock;
  delete payload;
  if (tsfnToRelease != nullptr) {
    napi_release_threadsafe_function(tsfnToRelease, napi_tsfn_release);
  }
}

bool CreateAsyncStringPromise(
    napi_env env,
    const char* resourceName,
    bool unrefForPrompt,
    napi_value* outPromise,
    std::shared_ptr<AsyncStringContext>& outCtx) {
  auto ctx = std::make_shared<AsyncStringContext>();
  if (napi_create_promise(env, &ctx->deferred, outPromise) != napi_ok) {
    return false;
  }
  auto* tsfnHolder = new std::shared_ptr<AsyncStringContext>(ctx);
  napi_value nameVal = MakeString(env, resourceName);
  napi_status status = napi_create_threadsafe_function(
      env,
      nullptr,
      nullptr,
      nameVal,
      1,
      1,
      nullptr,
      FinalizeAsyncStringContext,
      tsfnHolder,
      ResolveStringOnJsThread,
      &ctx->tsfn);
  if (status != napi_ok) {
    delete tsfnHolder;
    napi_resolve_deferred(env, ctx->deferred, MakeString(env, "unsupported"));
    ctx->deferred = nullptr;
    return false;
  }
  auto* cleanupHolder = new std::shared_ptr<AsyncStringContext>(ctx);
  if (napi_add_env_cleanup_hook(env, OnAsyncStringEnvCleanup, cleanupHolder) == napi_ok) {
    std::lock_guard<std::mutex> lock(ctx->mu);
    ctx->cleanupHookArg = cleanupHolder;
    ctx->cleanupHookRegistered = true;
  } else {
    delete cleanupHolder;
  }
  if (unrefForPrompt) {
    // Unref user-blocking TCC/auth prompt handles so quitting TideHand while a sheet is open never hangs shutdown.
    napi_unref_threadsafe_function(env, ctx->tsfn);
  }
  outCtx = std::move(ctx);
  return true;
}

void CompleteAsyncString(const std::shared_ptr<AsyncStringContext>& ctx, const char* result) {
  if (!ctx) return;
  if (ctx->completed.test_and_set(std::memory_order_acq_rel)) return;
  napi_threadsafe_function tsfnToAbort = nullptr;
  {
    std::lock_guard<std::mutex> lock(ctx->mu);
    if (ctx->closed.load(std::memory_order_acquire) || ctx->tsfn == nullptr) return;
    auto* payload = new std::string(result ? result : "unsupported");
    // Single-shot completion into max_queue_size=1 TSFN: nonblocking avoids any mutex inversion with env cleanup.
    napi_status callStatus = napi_call_threadsafe_function(ctx->tsfn, payload, napi_tsfn_nonblocking);
    if (callStatus != napi_ok) {
      delete payload;
      tsfnToAbort = ctx->tsfn;
      ctx->tsfn = nullptr;
    }
  }
  if (tsfnToAbort != nullptr) {
    napi_release_threadsafe_function(tsfnToAbort, napi_tsfn_abort);
  }
}

bool HasAppBundleContext() {
  @autoreleasepool {
    @try {
      NSBundle* bundle = [NSBundle mainBundle];
      if (bundle == nil) return false;
      NSString* bundleId = [bundle bundleIdentifier];
      NSString* bundlePath = [bundle bundlePath];
      if (bundleId == nil || [bundleId length] == 0) return false;
      if (bundlePath == nil || ![bundlePath hasSuffix:@".app"]) return false;
      return true;
    } @catch (NSException* /*e*/) {
      return false;
    }
  }
}

const char* MapNotificationStatus(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusAuthorized:
      return "granted";
    case UNAuthorizationStatusDenied:
      return "denied";
    case UNAuthorizationStatusNotDetermined:
      return "not-determined";
    case UNAuthorizationStatusProvisional:
      return "provisional";
    default:
      return "not-determined";
  }
}

const char* MapEventStoreStatus(EKAuthorizationStatus status) {
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
  if (@available(macOS 14.0, *)) {
    if (status == EKAuthorizationStatusFullAccess) return "granted";
    if (status == EKAuthorizationStatusWriteOnly) return "write-only";
  }
#endif
  switch (status) {
    case EKAuthorizationStatusNotDetermined:
      return "not-determined";
    case EKAuthorizationStatusRestricted:
      return "restricted";
    case EKAuthorizationStatusDenied:
      return "denied";
    case EKAuthorizationStatusAuthorized:
      return "granted";
    default:
      return "not-determined";
  }
}

const char* MapContactsStatus(CNAuthorizationStatus status) {
  switch (status) {
    case CNAuthorizationStatusAuthorized:
      return "granted";
    case CNAuthorizationStatusDenied:
      return "denied";
    case CNAuthorizationStatusRestricted:
      return "restricted";
    case CNAuthorizationStatusNotDetermined:
      return "not-determined";
    default:
      return "not-determined";
  }
}

const char* MapAutomationOsStatus(OSStatus status) {
  if (status == noErr) return "granted";
  if (status == errAEEventNotPermitted) return "denied";
  if (status == errAEEventWouldRequireUserConsent) return "not-determined";
  if (status == procNotFound) return "target-not-running";
  return "unsupported";
}

OSStatus ProbeAutomationBundle(const std::string& bundleId, bool askUserIfNeeded) {
  if (bundleId.empty()) return paramErr;
  AEAddressDesc targetDesc;
  OSErr err = AECreateDesc(typeApplicationBundleID, bundleId.c_str(), bundleId.size(), &targetDesc);
  if (err != noErr) return err;
  OSStatus status = AEDeterminePermissionToAutomateTarget(&targetDesc, typeWildCard, typeWildCard, askUserIfNeeded);
  AEDisposeDesc(&targetDesc);
  return status;
}

bool EnsureTargetAppRunningHidden(const std::string& bundleId) {
  @autoreleasepool {
    @try {
      NSString* nsBundleId = [NSString stringWithUTF8String:bundleId.c_str()];
      if (nsBundleId == nil || [nsBundleId length] == 0) return false;
      NSArray<NSRunningApplication*>* running =
          [NSRunningApplication runningApplicationsWithBundleIdentifier:nsBundleId];
      if (running.count > 0) return true;

      NSURL* appUrl = [[NSWorkspace sharedWorkspace] URLForApplicationWithBundleIdentifier:nsBundleId];
      if (appUrl == nil) return false;

      NSWorkspaceOpenConfiguration* config = [NSWorkspaceOpenConfiguration configuration];
      config.activates = NO;
      config.hides = YES;

      dispatch_semaphore_t sem = dispatch_semaphore_create(0);
      auto launched = std::make_shared<std::atomic<bool>>(false);
      [[NSWorkspace sharedWorkspace] openApplicationAtURL:appUrl
                                            configuration:config
                                        completionHandler:^(NSRunningApplication* app, NSError* error) {
                                          launched->store(app != nil && error == nil, std::memory_order_release);
                                          dispatch_semaphore_signal(sem);
                                        }];
      dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5.0 * NSEC_PER_SEC)));
      if (!launched->load(std::memory_order_acquire)) {
        // Re-check process table in case the launch completed right around timeout.
        if ([NSRunningApplication runningApplicationsWithBundleIdentifier:nsBundleId].count == 0) {
          return false;
        }
      }

      // Wait briefly until AppleEvents registers the newly launched target process.
      for (int i = 0; i < 20; ++i) {
        if ([NSRunningApplication runningApplicationsWithBundleIdentifier:nsBundleId].count > 0) {
          usleep(150 * 1000);
          return true;
        }
        usleep(100 * 1000);
      }
      return true;
    } @catch (NSException* /*e*/) {
      return false;
    }
  }
}

// --- Exported Node-API callbacks ---

napi_value GetNotificationStatus(napi_env env, napi_callback_info /*info*/) {
  napi_value promise = nullptr;
  std::shared_ptr<AsyncStringContext> ctx;
  if (!CreateAsyncStringPromise(env, "getNotificationStatus", false, &promise, ctx)) {
    return promise;
  }
  if (!HasAppBundleContext()) {
    CompleteAsyncString(ctx, "unsupported");
    return promise;
  }
  @autoreleasepool {
    @try {
      UNUserNotificationCenter* center = [UNUserNotificationCenter currentNotificationCenter];
      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings* settings) {
        CompleteAsyncString(ctx, MapNotificationStatus(settings.authorizationStatus));
      }];
    } @catch (NSException* /*e*/) {
      CompleteAsyncString(ctx, "unsupported");
    }
  }
  return promise;
}

napi_value RequestNotificationAccess(napi_env env, napi_callback_info /*info*/) {
  napi_value promise = nullptr;
  std::shared_ptr<AsyncStringContext> ctx;
  if (!CreateAsyncStringPromise(env, "requestNotificationAccess", true, &promise, ctx)) {
    return promise;
  }
  if (!HasAppBundleContext()) {
    CompleteAsyncString(ctx, "unsupported");
    return promise;
  }
  @autoreleasepool {
    @try {
      UNUserNotificationCenter* center = [UNUserNotificationCenter currentNotificationCenter];
      UNAuthorizationOptions opts =
          UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
      [center requestAuthorizationWithOptions:opts
                            completionHandler:^(BOOL granted, NSError* /*error*/) {
                              CompleteAsyncString(ctx, granted ? "granted" : "denied");
                            }];
    } @catch (NSException* /*e*/) {
      CompleteAsyncString(ctx, "unsupported");
    }
  }
  return promise;
}

napi_value GetEventStoreStatus(napi_env env, napi_callback_info info) {
  std::string kind;
  if (!ReadStringArg(env, info, 0, kind)) {
    return MakeString(env, "unsupported");
  }
  EKEntityType entityType = (kind == "reminders") ? EKEntityTypeReminder : EKEntityTypeEvent;
  if (kind != "calendar" && kind != "reminders") {
    return MakeString(env, "unsupported");
  }
  @autoreleasepool {
    @try {
      EKAuthorizationStatus status = [EKEventStore authorizationStatusForEntityType:entityType];
      return MakeString(env, MapEventStoreStatus(status));
    } @catch (NSException* /*e*/) {
      return MakeString(env, "unsupported");
    }
  }
}

napi_value RequestEventStoreAccess(napi_env env, napi_callback_info info) {
  std::string kind;
  napi_value promise = nullptr;
  std::shared_ptr<AsyncStringContext> ctx;
  if (!CreateAsyncStringPromise(env, "requestEventStoreAccess", true, &promise, ctx)) {
    return promise;
  }
  if (!ReadStringArg(env, info, 0, kind) || (kind != "calendar" && kind != "reminders")) {
    CompleteAsyncString(ctx, "unsupported");
    return promise;
  }
  @autoreleasepool {
    @try {
      EKEventStore* store = [[EKEventStore alloc] init];
      if (kind == "calendar") {
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
        if (@available(macOS 14.0, *)) {
          [store requestFullAccessToEventsWithCompletion:^(BOOL granted, NSError* /*error*/) {
            (void)store;
            CompleteAsyncString(ctx, granted ? "granted" : "denied");
          }];
          return promise;
        }
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [store requestAccessToEntityType:EKEntityTypeEvent
                              completion:^(BOOL granted, NSError* /*error*/) {
                                (void)store;
                                CompleteAsyncString(ctx, granted ? "granted" : "denied");
                              }];
#pragma clang diagnostic pop
      } else {
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
        if (@available(macOS 14.0, *)) {
          [store requestFullAccessToRemindersWithCompletion:^(BOOL granted, NSError* /*error*/) {
            (void)store;
            CompleteAsyncString(ctx, granted ? "granted" : "denied");
          }];
          return promise;
        }
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [store requestAccessToEntityType:EKEntityTypeReminder
                              completion:^(BOOL granted, NSError* /*error*/) {
                                (void)store;
                                CompleteAsyncString(ctx, granted ? "granted" : "denied");
                              }];
#pragma clang diagnostic pop
      }
    } @catch (NSException* /*e*/) {
      CompleteAsyncString(ctx, "unsupported");
    }
  }
  return promise;
}

napi_value GetContactsStatus(napi_env env, napi_callback_info /*info*/) {
  @autoreleasepool {
    @try {
      CNAuthorizationStatus status = [CNContactStore authorizationStatusForEntityType:CNEntityTypeContacts];
      return MakeString(env, MapContactsStatus(status));
    } @catch (NSException* /*e*/) {
      return MakeString(env, "unsupported");
    }
  }
}

napi_value RequestContactsAccess(napi_env env, napi_callback_info /*info*/) {
  napi_value promise = nullptr;
  std::shared_ptr<AsyncStringContext> ctx;
  if (!CreateAsyncStringPromise(env, "requestContactsAccess", true, &promise, ctx)) {
    return promise;
  }
  @autoreleasepool {
    @try {
      CNContactStore* store = [[CNContactStore alloc] init];
      [store requestAccessForEntityType:CNEntityTypeContacts
                      completionHandler:^(BOOL granted, NSError* /*error*/) {
                        (void)store;
                        CompleteAsyncString(ctx, granted ? "granted" : "denied");
                      }];
    } @catch (NSException* /*e*/) {
      CompleteAsyncString(ctx, "unsupported");
    }
  }
  return promise;
}

napi_value GetAutomationStatus(napi_env env, napi_callback_info info) {
  std::string bundleId;
  if (!ReadStringArg(env, info, 0, bundleId) || bundleId.empty()) {
    return MakeString(env, "unsupported");
  }
  OSStatus status = ProbeAutomationBundle(bundleId, false);
  return MakeString(env, MapAutomationOsStatus(status));
}

napi_value RequestAutomationAccess(napi_env env, napi_callback_info info) {
  std::string bundleId;
  napi_value promise = nullptr;
  std::shared_ptr<AsyncStringContext> ctx;
  if (!CreateAsyncStringPromise(env, "requestAutomationAccess", true, &promise, ctx)) {
    return promise;
  }
  if (!ReadStringArg(env, info, 0, bundleId) || bundleId.empty()) {
    CompleteAsyncString(ctx, "unsupported");
    return promise;
  }
  std::string capturedBundleId = bundleId;
  dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
    OSStatus status = ProbeAutomationBundle(capturedBundleId, false);
    if (status == procNotFound) {
      if (EnsureTargetAppRunningHidden(capturedBundleId)) {
        // Retry briefly while the target process finishes registering its AppleEvent port.
        for (int attempt = 0; attempt < 5; ++attempt) {
          status = ProbeAutomationBundle(capturedBundleId, false);
          if (status != procNotFound) break;
          usleep(250 * 1000);
        }
        if (status == errAEEventWouldRequireUserConsent || status == procNotFound) {
          status = ProbeAutomationBundle(capturedBundleId, true);
        }
      }
    } else if (status == errAEEventWouldRequireUserConsent) {
      status = ProbeAutomationBundle(capturedBundleId, true);
    }
    CompleteAsyncString(ctx, MapAutomationOsStatus(status));
  });
  return promise;
}

napi_value GetFullDiskAccessStatus(napi_env env, napi_callback_info /*info*/) {
  // Non-prompting read probe against FDA-gated TCC/system locations.
  const char* home = getenv("HOME");
  std::string userTcc = home ? (std::string(home) + "/Library/Application Support/com.apple.TCC/TCC.db") : "";
  std::string userSafari = home ? (std::string(home) + "/Library/Safari/CloudTabs.db") : "";
  const char* candidates[] = {
      userTcc.empty() ? nullptr : userTcc.c_str(),
      "/Library/Application Support/com.apple.TCC/TCC.db",
      userSafari.empty() ? nullptr : userSafari.c_str(),
  };
  bool sawDenied = false;
  for (const char* path : candidates) {
    if (!path) continue;
    int fd = open(path, O_RDONLY);
    if (fd >= 0) {
      close(fd);
      return MakeString(env, "granted");
    }
    if (errno == EPERM || errno == EACCES) {
      sawDenied = true;
    }
  }
  return MakeString(env, sawDenied ? "denied" : "not-determined");
}

napi_value GetScreenRecordingStatus(napi_env env, napi_callback_info /*info*/) {
  return MakeString(env, CGPreflightScreenCaptureAccess() ? "granted" : "denied");
}

napi_value RequestScreenRecordingAccess(napi_env env, napi_callback_info /*info*/) {
  return MakeBool(env, CGRequestScreenCaptureAccess());
}

napi_value GetAccessibilityStatus(napi_env env, napi_callback_info /*info*/) {
  return MakeString(env, AXIsProcessTrusted() ? "granted" : "denied");
}

napi_value PromptAccessibilityAccess(napi_env env, napi_callback_info /*info*/) {
  @autoreleasepool {
    @try {
      NSDictionary* options = @{(__bridge id)kAXTrustedCheckOptionPrompt : @YES};
      Boolean trusted = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
      return MakeBool(env, trusted);
    } @catch (NSException* /*e*/) {
      return MakeBool(env, false);
    }
  }
}

napi_value GetDisplayNotchMetrics(napi_env env, napi_callback_info /*info*/) {
  @autoreleasepool {
    double topInset = 0.0;
    double leftInset = 0.0;
    double rightInset = 0.0;
    @try {
      if (@available(macOS 12.0, *)) {
        NSScreen* primary = [NSScreen mainScreen];
        if (primary == nil) {
          NSArray<NSScreen*>* screens = [NSScreen screens];
          if (screens.count > 0) primary = screens[0];
        }
        if (primary != nil) {
          NSEdgeInsets insets = primary.safeAreaInsets;
          topInset = insets.top > 0 ? insets.top : 0.0;
          leftInset = insets.left > 0 ? insets.left : 0.0;
          rightInset = insets.right > 0 ? insets.right : 0.0;
        }
      }
    } @catch (NSException* /*e*/) {
      topInset = 0.0;
      leftInset = 0.0;
      rightInset = 0.0;
    }
    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    napi_value topVal = nullptr;
    napi_value leftVal = nullptr;
    napi_value rightVal = nullptr;
    napi_create_double(env, topInset, &topVal);
    napi_create_double(env, leftInset, &leftVal);
    napi_create_double(env, rightInset, &rightVal);
    napi_set_named_property(env, obj, "topInset", topVal);
    napi_set_named_property(env, obj, "leftInset", leftVal);
    napi_set_named_property(env, obj, "rightInset", rightVal);
    return obj;
  }
}

napi_value CanEvaluateSystemAuth(napi_env env, napi_callback_info /*info*/) {
  @autoreleasepool {
    @try {
      LAContext* ctx = [[LAContext alloc] init];
      NSError* err = nil;
      BOOL canEvaluate = [ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&err];
      return MakeBool(env, canEvaluate == YES);
    } @catch (NSException* /*e*/) {
      return MakeBool(env, false);
    }
  }
}

napi_value EvaluateSystemAuth(napi_env env, napi_callback_info info) {
  std::string reasonUtf8 = "Unlock TideHand";
  ReadStringArg(env, info, 0, reasonUtf8);
  if (reasonUtf8.empty()) {
    reasonUtf8 = "Unlock TideHand";
  }

  napi_value promise = nullptr;
  std::shared_ptr<AsyncStringContext> ctx;
  if (!CreateAsyncStringPromise(env, "tidehand.macos.evaluateSystemAuth", true, &promise, ctx)) {
    return promise;
  }

  @autoreleasepool {
    @try {
      LAContext* authCtx = [[LAContext alloc] init];
      NSError* preflightErr = nil;
      if (![authCtx canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&preflightErr]) {
        CompleteAsyncString(ctx, "unavailable");
        return promise;
      }
      {
        std::lock_guard<std::mutex> lock(ctx->mu);
        ctx->onEnvCleanup = ^{
          [authCtx invalidate];
        };
      }
      NSString* reason = [NSString stringWithUTF8String:reasonUtf8.c_str()];
      if (reason == nil || reason.length == 0) {
        reason = @"Unlock TideHand";
      }
      [authCtx evaluatePolicy:LAPolicyDeviceOwnerAuthentication
              localizedReason:reason
                        reply:^(BOOL success, NSError* error) {
                          // Retain authCtx across the async evaluation so ARC never cancels the sheet early.
                          (void)authCtx;
                          if (success) {
                            CompleteAsyncString(ctx, "ok");
                            return;
                          }
                          if (error != nil &&
                              (error.code == LAErrorUserCancel || error.code == LAErrorSystemCancel ||
                               error.code == LAErrorAppCancel)) {
                            CompleteAsyncString(ctx, "cancelled");
                            return;
                          }
                          CompleteAsyncString(ctx, "failed");
                        }];
    } @catch (NSException* /*e*/) {
      CompleteAsyncString(ctx, "unavailable");
    }
  }
  return promise;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
      {"getNotificationStatus", nullptr, GetNotificationStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"requestNotificationAccess", nullptr, RequestNotificationAccess, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"getEventStoreStatus", nullptr, GetEventStoreStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"requestEventStoreAccess", nullptr, RequestEventStoreAccess, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getContactsStatus", nullptr, GetContactsStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"requestContactsAccess", nullptr, RequestContactsAccess, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getAutomationStatus", nullptr, GetAutomationStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"requestAutomationAccess", nullptr, RequestAutomationAccess, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getFullDiskAccessStatus", nullptr, GetFullDiskAccessStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getScreenRecordingStatus", nullptr, GetScreenRecordingStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"requestScreenRecordingAccess", nullptr, RequestScreenRecordingAccess, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"getAccessibilityStatus", nullptr, GetAccessibilityStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"promptAccessibilityAccess", nullptr, PromptAccessibilityAccess, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"getDisplayNotchMetrics", nullptr, GetDisplayNotchMetrics, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"canEvaluateSystemAuth", nullptr, CanEvaluateSystemAuth, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"evaluateSystemAuth", nullptr, EvaluateSystemAuth, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
