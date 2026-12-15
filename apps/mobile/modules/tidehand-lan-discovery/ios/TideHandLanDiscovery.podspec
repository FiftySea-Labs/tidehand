Pod::Spec.new do |s|
  s.name           = 'TideHandLanDiscovery'
  s.version        = '0.1.0'
  s.summary        = 'Native iOS Bonjour/mDNS discovery for TideHand LAN hosts'
  s.description    = 'Browses _tidehand._tcp. in local. via NetServiceBrowser and emits bounded IPv4 addresses and TXT metadata.'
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
