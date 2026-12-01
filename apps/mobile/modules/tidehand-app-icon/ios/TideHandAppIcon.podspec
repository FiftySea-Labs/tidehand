Pod::Spec.new do |s|
  s.name           = 'TideHandAppIcon'
  s.version        = '0.1.0'
  s.summary        = 'Native iOS alternate App Icon switcher for TideHand Mobile'
  s.description    = 'Wraps UIApplication.shared.setAlternateIconName with compiled CFBundleAlternateIcons introspection.'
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
