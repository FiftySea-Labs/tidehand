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
    hostName: 'Home',
    kind: 'attention.approval',
    title: '采采交易员',
    subtitle: '每日持仓与关注同步',
    body: '本轮有实际变更：601138.SH 已清仓',
    deepLink: 'tidehand://host/host-mac-1/attention/att-1',
    collapseId: 'th:host-mac-1:att:att-1',
    attentionId: 'att-1',
    quickActions: [
      { id: 'allow_once', label: '仅允许一次' },
      { id: 'deny', label: '拒绝' },
    ],
    sender: {
      id: 'bot:trader-1',
      name: '采采交易员',
      kind: 'bot',
      tone: 'coral',
      emoji: '📈',
      initial: '采',
    },
  });

  const l1HighRiskEnvelope = sealPushNotification(nodeCryptoProvider, secret, {
    hostId: 'host-mac-1',
    hostName: 'Home',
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

  let subSingleWithTask = TideHandNotificationFormat.resolveSubtitle(subtitle: l2.subtitle, hostName: l2.hostName, pairedHostCount: 1) ?? ""
  let subSingleEmpty = TideHandNotificationFormat.resolveSubtitle(subtitle: nil, hostName: l2.hostName, pairedHostCount: 1) ?? ""
  let subMultiWithTask = TideHandNotificationFormat.resolveSubtitle(subtitle: l2.subtitle, hostName: l2.hostName, pairedHostCount: 2) ?? ""
  let subMultiEmpty = TideHandNotificationFormat.resolveSubtitle(subtitle: nil, hostName: l2.hostName, pairedHostCount: 2) ?? ""
  let subMultiDedupe = TideHandNotificationFormat.resolveSubtitle(subtitle: "Home · 测试推送", hostName: "Home", pairedHostCount: 2) ?? ""
  let zhFallback = TideHandNotificationFormat.localizedFallback(prefsTitle: nil, prefsBody: nil, preferredLanguages: ["zh-Hans-CN"])
  let enFallback = TideHandNotificationFormat.localizedFallback(prefsTitle: nil, prefsBody: nil, preferredLanguages: ["en-US"])

  let out: [String: Any] = [
    "l2Title": l2.title,
    "l2Subtitle": l2.subtitle ?? "",
    "l2Body": l2.body,
    "l2DeepLink": l2.deepLink,
    "l2ActionsCount": l2.quickActions?.count ?? 0,
    "l2SenderId": l2.sender?.id ?? "",
    "l2SenderEmoji": l2.sender?.emoji ?? "",
    "l1RequiresUnlock": l1.requiresUnlock == true,
    "l1ActionsCount": l1.quickActions?.count ?? 0,
    "subSingleWithTask": subSingleWithTask,
    "subSingleEmpty": subSingleEmpty,
    "subMultiWithTask": subMultiWithTask,
    "subMultiEmpty": subMultiEmpty,
    "subMultiDedupe": subMultiDedupe,
    "zhFallbackTitle": zhFallback.title,
    "zhFallbackBody": zhFallback.body,
    "enFallbackTitle": enFallback.title,
    "enFallbackBody": enFallback.body,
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
      l2Subtitle: string;
      l2Body: string;
      l2DeepLink: string;
      l2ActionsCount: number;
      l2SenderId: string;
      l2SenderEmoji: string;
      l1RequiresUnlock: boolean;
      l1ActionsCount: number;
      subSingleWithTask: string;
      subSingleEmpty: string;
      subMultiWithTask: string;
      subMultiEmpty: string;
      subMultiDedupe: string;
      zhFallbackTitle: string;
      zhFallbackBody: string;
      enFallbackTitle: string;
      enFallbackBody: string;
    };
    assert.equal(result.l2Title, '采采交易员');
    assert.equal(result.l2Subtitle, '每日持仓与关注同步');
    assert.equal(result.l2Body, '本轮有实际变更：601138.SH 已清仓');
    assert.equal(result.l2DeepLink, 'tidehand://host/host-mac-1/attention/att-1');
    assert.equal(result.l2ActionsCount, 2);
    assert.equal(result.l2SenderId, 'bot:trader-1');
    assert.equal(result.l2SenderEmoji, '📈');
    assert.equal(result.l1RequiresUnlock, true);
    assert.equal(result.l1ActionsCount, 0);
    assert.equal(result.subSingleWithTask, '每日持仓与关注同步');
    assert.equal(result.subSingleEmpty, '');
    assert.equal(result.subMultiWithTask, '每日持仓与关注同步 · Home');
    assert.equal(result.subMultiEmpty, 'Home');
    assert.equal(result.subMultiDedupe, 'Home · 测试推送');
    assert.equal(result.zhFallbackTitle, '搭把手');
    assert.equal(result.zhFallbackBody, '你有一条新通知。');
    assert.equal(result.enFallbackTitle, 'TideHand');
    assert.equal(result.enFallbackBody, 'You have a new notification.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('iOS NotificationAvatarRasterizer.parseSvgPath parses T/t and S/s smooth Bezier commands (milk-carton regression)', (t) => {
  if (process.platform !== 'darwin') {
    t.skip('Swift CoreGraphics path parser check runs on macOS hosts');
    return;
  }

  const modulePath = join(
    process.cwd(),
    'apps',
    'mobile',
    'modules',
    'tidehand-push-seal',
    'ios',
    'TideHandPushSealModule.swift',
  );
  const fullSwift = readFileSync(modulePath, 'utf8');
  const parseStart = fullSwift.indexOf('static func parseSvgPath(');
  assert.ok(parseStart > 0, 'TideHandPushSealModule.swift must contain parseSvgPath');
  const parseSection = fullSwift.slice(parseStart).replace(/\}\s*$/, '');

  const harness = `
import CoreGraphics
import Foundation

enum TestParser {
  ${parseSection}
}

guard let milkPath = TestParser.parseSvgPath("M16 58Q27 48 40 58T63 58V80H16Z") else {
  fputs("MILK_PATH_NIL\\n", stderr)
  exit(2)
}
let milkBox = milkPath.boundingBoxOfPath
guard let smoothCubic = TestParser.parseSvgPath("M10 20C20 10 30 10 40 20S60 30 70 20Z") else {
  fputs("CUBIC_PATH_NIL\\n", stderr)
  exit(3)
}
let cubicBox = smoothCubic.boundingBoxOfPath
let out: [String: Any] = [
  "milkMinX": Double(milkBox.minX),
  "milkMaxX": Double(milkBox.maxX),
  "milkMinY": Double(milkBox.minY),
  "milkMaxY": Double(milkBox.maxY),
  "cubicMaxX": Double(cubicBox.maxX),
]
let data = try JSONSerialization.data(withJSONObject: out)
print(String(data: data, encoding: .utf8)!)
`;

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-swift-svg-'));
  try {
    const file = join(dir, 'main.swift');
    writeFileSync(file, harness, 'utf8');
    const stdout = execFileSync('xcrun', ['swift', file], { encoding: 'utf8', timeout: 30_000 });
    const parsed = JSON.parse(stdout.trim()) as {
      milkMinX: number;
      milkMaxX: number;
      milkMinY: number;
      milkMaxY: number;
      cubicMaxX: number;
    };
    assert.ok(Math.abs(parsed.milkMinX - 16) < 0.5, `Expected milkMinX ~ 16, got ${parsed.milkMinX}`);
    assert.ok(Math.abs(parsed.milkMaxX - 63) < 0.5, `Expected milkMaxX ~ 63, got ${parsed.milkMaxX}`);
    assert.ok(parsed.milkMinY <= 54, `Expected milkMinY <= 54, got ${parsed.milkMinY}`);
    assert.ok(Math.abs(parsed.milkMaxY - 80) < 0.5, `Expected milkMaxY ~ 80, got ${parsed.milkMaxY}`);
    assert.ok(Math.abs(parsed.cubicMaxX - 70) < 0.5, `Expected cubicMaxX ~ 70, got ${parsed.cubicMaxX}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
