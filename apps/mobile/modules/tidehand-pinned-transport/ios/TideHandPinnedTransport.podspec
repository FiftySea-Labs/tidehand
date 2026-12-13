Pod::Spec.new do |s|
  s.name           = 'TideHandPinnedTransport'
  s.version        = '0.1.0'
  s.summary        = 'SPKI-pinned TLS 1.3 HTTP and WebSocket transport via Apple Network.framework'
  s.description    = 'Enables strict SPKI SHA-256 certificate pinning over Network.framework (NWConnection + NWProtocolTLS + NWProtocolWebSocket) for user self-hosted IP:port TideHand relays without weakening App Transport Security.'
  s.author         = 'TideHand'
  s.homepage       = 'https://github.com/FiftySea-Labs/tidehand'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'Network', 'Security', 'CryptoKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = '**/*.{h,m,mm,swift}'
end
