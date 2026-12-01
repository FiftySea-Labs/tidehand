Pod::Spec.new do |s|
  s.name           = 'TideHandPushSeal'
  s.version        = '0.1.0'
  s.summary        = 'App Group Keychain sync for TideHand sealed E2EE push notifications'
  s.description    = 'Mirrors per-host 32-byte push seal secrets into the shared App Group Keychain for NotificationServiceExtension decryption.'
  s.author         = 'TideHand'
  s.homepage       = 'https://github.com/FiftySea-Labs/tidehand'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
