Pod::Spec.new do |s|
  s.name           = 'TideHandShareSnapshot'
  s.version        = '0.1.0'
  s.summary        = 'Native tiled HTML-to-PNG snapshot renderer for TideHand Mobile'
  s.description    = 'Renders offline zero-script conversation share HTML into stitched HiDPI PNGs using WKWebView.takeSnapshot.'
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
