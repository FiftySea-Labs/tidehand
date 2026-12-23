Pod::Spec.new do |s|
  s.name           = 'TideHandDocScanner'
  s.version        = '0.1.0'
  s.summary        = 'Native iOS VisionKit and PDFKit document scanner for TideHand Mobile'
  s.description    = 'Captures multi-page documents using VNDocumentCameraViewController, writes JPEG pages directly to disk, and optionally merges them via PDFKit.'
  s.author         = 'TideHand'
  s.homepage       = 'https://github.com/FiftySea-Labs/tidehand'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.weak_frameworks = 'VisionKit', 'PDFKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
