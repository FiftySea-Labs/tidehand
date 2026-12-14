const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod } = require('expo/config-plugins');

const PODFILE_EXPO_NATIVE_GUARDS_MARKER = '# [tidehand:expo-native-crash-guards]';
const PODFILE_EXPO_NATIVE_GUARDS_SNIPPET = `
    ${PODFILE_EXPO_NATIVE_GUARDS_MARKER}
    node_modules_root = File.expand_path('../node_modules', __dir__)

    # 1. expo-sharing: ensure UIActivityViewController completion always resolves the promise
    #    even when a share extension is opened and then cancelled (type != nil && !completed).
    sharing_swift = File.join(node_modules_root, 'expo-sharing/ios/SharingModule.swift')
    if File.exist?(sharing_swift)
      src = File.read(sharing_swift)
      unless src.include?('[tidehand:sharing-completion-guard]')
        anchor = "      activityController.completionWithItemsHandler = { type, completed, _, _ in\\n        // user shared an item\\n        if type != nil && completed {\\n          promise.resolve(nil)\\n        }\\n\\n        // dismissed without action\\n        if type == nil && !completed {\\n          promise.resolve(nil)\\n        }\\n      }"
        replacement = <<~SWIFT.chomp
          var didResolveShare = false
          activityController.completionWithItemsHandler = { _, _, _, _ in
            // [tidehand:sharing-completion-guard] Always settle once on share sheet dismissal.
            guard !didResolveShare else { return }
            didResolveShare = true
            promise.resolve(nil)
          }
        SWIFT
        patched = src.sub(anchor, replacement)
        if patched != src
          File.chmod(0o644, sharing_swift)
          File.write(sharing_swift, patched)
        end
      end
    end

    # 2. expo-network: guard nil ifa_addr on VPN/tunnel interfaces (e.g. utun) and
    #    recreate NWPathMonitor cleanly across stop/start observing cycles.
    network_swift = File.join(node_modules_root, 'expo-network/ios/NetworkModule.swift')
    if File.exist?(network_swift)
      src = File.read(network_swift)
      unless src.include?('[tidehand:network-nil-addr-guard]')
        patched = src
          .sub(
            "  private let monitor = NWPathMonitor()",
            "  // [tidehand:network-nil-addr-guard] Use replaceable NWPathMonitor so re-observing after cancel stays safe.\\n  private var monitor: NWPathMonitor?"
          )
          .sub(
            "    OnStopObserving(onNetworkStateChanged) {\\n      monitor.cancel()\\n    }\\n\\n    OnDestroy {\\n      monitor.cancel()\\n    }",
            "    OnStopObserving(onNetworkStateChanged) {\\n      monitor?.cancel()\\n      monitor = nil\\n    }\\n\\n    OnDestroy {\\n      monitor?.cancel()\\n      monitor = nil\\n    }"
          )
          .sub(
            "  private func setupNetworkMonitoring() {\\n    monitor.pathUpdateHandler = { [weak self] path in\\n      guard let self else {\\n        return\\n      }\\n      self.emitNetworkStateChange(path: path)\\n    }\\n    monitor.start(queue: monitorQueue)\\n  }",
            "  private func setupNetworkMonitoring() {\\n    monitor?.cancel()\\n    let nextMonitor = NWPathMonitor()\\n    nextMonitor.pathUpdateHandler = { [weak self] path in\\n      guard let self else {\\n        return\\n      }\\n      self.emitNetworkStateChange(path: path)\\n    }\\n    monitor = nextMonitor\\n    nextMonitor.start(queue: monitorQueue)\\n  }"
          )
          .sub(
            "      let family = temp.ifa_addr.pointee.sa_family",
            "      guard let addr = temp.ifa_addr else { continue }\\n      let family = addr.pointee.sa_family"
          )
        if patched != src
          File.chmod(0o644, network_swift)
          File.write(network_swift, patched)
        end
      end
    end

    # 3. expo-document-picker: guard empty URL arrays before indexing urls[0].
    doc_picker_swift = File.join(node_modules_root, 'expo-document-picker/ios/DocumentPickerModule.swift')
    if File.exist?(doc_picker_swift)
      src = File.read(doc_picker_swift)
      unless src.include?('[tidehand:docpicker-empty-urls-guard]')
        patched = src.sub(
          "      } else {\\n        let asset = try readDocumentDetails(\\n          documentUrl: urls[0],",
          "      } else if let firstUrl = urls.first {\\n        // [tidehand:docpicker-empty-urls-guard] Guard against empty document selection callbacks.\\n        let asset = try readDocumentDetails(\\n          documentUrl: firstUrl,"
        )
        if patched != src
          File.chmod(0o644, doc_picker_swift)
          File.write(doc_picker_swift, patched)
        end
      end
    end
`;

/**
 * Applies idempotent Expo SDK 53 iOS native crash guards via CocoaPods `post_install`
 * for `expo-sharing`, `expo-network`, and `expo-document-picker`.
 */
function withExpoNativeGuards(config) {
  return withDangerousMod(config, [
    'ios',
    (mod) => {
      const podfilePath = path.join(mod.modRequest.platformProjectRoot, 'Podfile');
      if (fs.existsSync(podfilePath)) {
        const original = fs.readFileSync(podfilePath, 'utf8');
        const anchor = 'installer.target_installation_results.pod_target_installation_results';
        if (original.includes(anchor) && !original.includes(PODFILE_EXPO_NATIVE_GUARDS_MARKER)) {
          const updated = original.replace(anchor, `${PODFILE_EXPO_NATIVE_GUARDS_SNIPPET.trimStart()}\n    ${anchor}`);
          fs.writeFileSync(podfilePath, updated, 'utf8');
        }
      }
      return mod;
    },
  ]);
}

module.exports = withExpoNativeGuards;
module.exports.PODFILE_EXPO_NATIVE_GUARDS_SNIPPET = PODFILE_EXPO_NATIVE_GUARDS_SNIPPET;
