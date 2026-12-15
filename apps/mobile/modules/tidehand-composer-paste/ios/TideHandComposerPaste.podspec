Pod::Spec.new do |s|
  s.name           = 'TideHandComposerPaste'
  s.version        = '0.1.0'
  s.summary        = 'Zero-replacement native iOS TextInput image/file paste wrapper for TideHand'
  s.description    = 'Intercepts media paste inside TideHandComposerPasteView via metadata-only pasteboard checks and bounded temporary file copies.'
  s.author         = 'TideHand'
  s.homepage       = 'https://github.com/FiftySea-Labs/tidehand'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'UniformTypeIdentifiers'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
