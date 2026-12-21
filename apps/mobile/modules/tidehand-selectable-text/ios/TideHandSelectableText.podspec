Pod::Spec.new do |s|
  s.name           = 'TideHandSelectableText'
  s.version        = '0.1.0'
  s.summary        = 'Native iOS UITextView partial selection and custom edit menu actions for TideHand'
  s.description    = 'Provides a scrollable attributed UITextView document sheet and an inline UITextView text block with iOS 16+ UIEditMenuInteraction custom actions.'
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
