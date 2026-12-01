import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodeBase64Url, sealPushNotification } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';

test('M14 P2 cross-engine interop: iOS NotificationService.swift CryptoKit decrypts Node sealPushNotification vectors and rejects tampering', (t) => {
  if (process.platform !== 'darwin') {
    t.skip('Swift CryptoKit compilation check runs on macOS hosts');
    return;
  }

  const swiftSourcePath = join(
    process.cwd(),
    'apps',
    'mobile',
    'plugins',
    'notification-service',
    'NotificationService.swift',
  );
  const fullSwift = readFileSync(swiftSourcePath, 'utf8');
  const marker = 'struct SealedPushEnvelopePayload';
  const cryptoSectionStart = fullSwift.indexOf(marker);
  assert.ok(cryptoSectionStart > 0, 'NotificationService.swift must contain SealedPushEnvelopePayload');

  // Extract pure CryptoKit + Codable structs (excluding UNNotificationServiceExtension UIKit/UserNotifications lifecycle).
  const cryptoSection = fullSwift.slice(cryptoSectionStart);

  const secret = nodeCryptoProvider.randomBytes(32);
  const wrongSecret = nodeCryptoProvider.randomBytes(32);

  const l2Envelope = sealPushNotification(nodeCryptoProvider, secret, {
    hostId: 'host-mac-1',
    hostName: 'Studio Mac',
    kind: 'attention.approval',
    title: 'Approve read_file',
    body: 'Read README.md in workspace',
    deepLink: 'tidehand://host/host-mac-1/attention/att-1',
    collapseId: 'th:host-mac-1:att:att-1',
    attentionId: 'att-1',
    quickActions: [
      { id: 'allow_once', label: 'Allow once' },
      { id: 'deny', label: 'Decline' },
    ],
  });

  const l1HighRiskEnvelope = sealPushNotification(nodeCryptoProvider, secret, {
    hostId: 'host-mac-1',
    hostName: 'Studio Mac',
    kind: 'attention.approval',
    title: 'Approve exec_shell',
    body: 'Run rm -rf dist',
    deepLink: 'tidehand://host/host-mac-1/attention/att-2',
    collapseId: 'th:host-mac-1:att:att-2',
    attentionId: 'att-2',
    requiresUnlock: true,
    quickActions: [],
  });

  // Tamper one character of ciphertext to verify GCM authentication rejection.
  const tamperedEnvelope = {
    ...l2Envelope,
    ct: (l2Envelope.ct[0] === 'A' ? 'B' : 'A') + l2Envelope.ct.slice(1),
  };

  const harness = `
import CryptoKit
import Foundation
import Security

${cryptoSection}

func run() throws {
  let args = CommandLine.arguments
  let secretB64 = args[1]
  let wrongSecretB64 = args[2]
  let l2Json = args[3]
  let l1Json = args[4]
  let tamperedJson = args[5]

  guard
    let secret = TideHandPushSealCrypto.decodeBase64Url(secretB64),
    let wrongSecret = TideHandPushSealCrypto.decodeBase64Url(wrongSecretB64),
    let l2Env = try? JSONDecoder().decode(SealedPushEnvelopePayload.self, from: Data(l2Json.utf8)),
    let l1Env = try? JSONDecoder().decode(SealedPushEnvelopePayload.self, from: Data(l1Json.utf8)),
    let tamperedEnv = try? JSONDecoder().decode(SealedPushEnvelopePayload.self, from: Data(tamperedJson.utf8))
  else {
    fputs("SETUP_FAILED\\n", stderr)
    exit(2)
  }

  guard let l2 = TideHandPushSealCrypto.open(secret: secret, envelope: l2Env) else {
    fputs("L2_OPEN_FAILED\\n", stderr)
    exit(3)
  }
  guard let l1 = TideHandPushSealCrypto.open(secret: secret, envelope: l1Env) else {
    fputs("L1_OPEN_FAILED\\n", stderr)
    exit(4)
  }
  if TideHandPushSealCrypto.open(secret: secret, envelope: tamperedEnv) != nil {
    fputs("TAMPER_ACCEPTED\\n", stderr)
    exit(5)
  }
  if TideHandPushSealCrypto.open(secret: wrongSecret, envelope: l2Env) != nil {
    fputs("WRONG_KEY_ACCEPTED\\n", stderr)
    exit(6)
  }

  let out: [String: Any] = [
    "l2Title": l2.title,
    "l2Body": l2.body,
    "l2DeepLink": l2.deepLink,
    "l2ActionsCount": l2.quickActions?.count ?? 0,
    "l1RequiresUnlock": l1.requiresUnlock == true,
    "l1ActionsCount": l1.quickActions?.count ?? 0,
  ]
  let data = try JSONSerialization.data(withJSONObject: out)
  print(String(data: data, encoding: .utf8)!)
}

try run()
`;

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-swift-seal-'));
  try {
    const file = join(dir, 'main.swift');
    writeFileSync(file, harness, 'utf8');
    const stdout = execFileSync(
      'xcrun',
      [
        'swift',
        file,
        encodeBase64Url(secret),
        encodeBase64Url(wrongSecret),
        JSON.stringify(l2Envelope),
        JSON.stringify(l1HighRiskEnvelope),
        JSON.stringify(tamperedEnvelope),
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    const result = JSON.parse(stdout.trim()) as {
      l2Title: string;
      l2Body: string;
      l2DeepLink: string;
      l2ActionsCount: number;
      l1RequiresUnlock: boolean;
      l1ActionsCount: number;
    };
    assert.equal(result.l2Title, 'Approve read_file');
    assert.equal(result.l2Body, 'Read README.md in workspace');
    assert.equal(result.l2DeepLink, 'tidehand://host/host-mac-1/attention/att-1');
    assert.equal(result.l2ActionsCount, 2);
    assert.equal(result.l1RequiresUnlock, true);
    assert.equal(result.l1ActionsCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
