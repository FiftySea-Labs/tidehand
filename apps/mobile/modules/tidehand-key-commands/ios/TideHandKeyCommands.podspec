Pod::Spec.new do |s|
  s.name           = 'TideHandKeyCommands'
  s.version        = '0.1.0'
  s.summary        = 'Native iPadOS hardware keyboard shortcuts host for TideHand Mobile'
  s.description    = 'Exposes UIKeyCommand shortcuts and iPadOS Command HUD discovery via an ExpoView host.'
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
