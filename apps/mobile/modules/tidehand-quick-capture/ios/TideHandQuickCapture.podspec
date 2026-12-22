Pod::Spec.new do |s|
  s.name           = 'TideHandQuickCapture'
  s.version        = '0.1.0'
  s.summary        = 'iOS App Intents (Siri Shortcuts) and Quick-Capture WidgetKit bridge for TideHand'
  s.description    = 'Exposes Siri App Intents (iOS 16+) and syncs minimal non-sensitive quick-capture widget snapshots to the shared App Group.'
  s.author         = 'TideHand'
  s.homepage       = 'https://github.com/FiftySea-Labs/tidehand'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.weak_frameworks = 'AppIntents', 'WidgetKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
