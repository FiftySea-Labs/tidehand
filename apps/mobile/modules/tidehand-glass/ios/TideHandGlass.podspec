Pod::Spec.new do |s|
  s.name           = 'TideHandGlass'
  s.version        = '0.1.0'
  s.summary        = 'Native iOS 26+ UIGlassEffect (Liquid Glass) view for TideHand Mobile'
  s.description    = 'Exposes UIVisualEffectView backed by UIGlassEffect on iOS 26+ with UIBlurEffect fallback.'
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
