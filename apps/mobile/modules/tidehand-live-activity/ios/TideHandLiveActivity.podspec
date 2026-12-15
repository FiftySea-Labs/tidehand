Pod::Spec.new do |s|
  s.name           = 'TideHandLiveActivity'
  s.version        = '0.1.0'
  s.summary        = 'iOS ActivityKit Live Activities bridge for TideHand'
  s.description    = 'Manages TideHand Live Activities on iOS 16.2+ with serial ActivityKit updates, dismiss tracking, and stale-date guards.'
  s.author         = 'TideHand'
  s.homepage       = 'https://github.com/FiftySea-Labs/tidehand'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.weak_frameworks = 'ActivityKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
