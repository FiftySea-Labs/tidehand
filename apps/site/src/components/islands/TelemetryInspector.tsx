import { Show, createSignal } from 'solid-js';
import type { Lang } from '../../data/copy';

interface Props {
  lang: Lang;
}

export default function TelemetryInspector(props: Props) {
  const isZh = () => props.lang === 'zh';
  const [buildType, setBuildType] = createSignal<'source' | 'official'>('source');

  const officialPayload = `{
  "event": "health_remote_connect",
  "surface": "desktop",
  "appVersion": "0.1.25",
  "os": "darwin",
  "arch": "arm64",
  "route": "lan_mdns",
  "outcome": "connected",
  "latencyMs": 4,
  "installId": "rotating-180d-uuid-v4",
  "clientIp": "[stripped in memory at edge — never logged]",
  "promptsOrFiles": "[strictly forbidden by allowlist schema]"
}`;

  return (
    <div class="telemetry-box">
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: '14px',
          'flex-wrap': 'wrap',
          'margin-bottom': '16px',
        }}
      >
        <div>
          <strong style={{ 'font-size': '15px' }}>
            {isZh() ? '实时检查遥测边界（所见即所发）' : 'Inspect the exact telemetry contract'}
          </strong>
          <div style={{ 'font-size': '13px', color: 'var(--muted)' }}>
            {isZh()
              ? '设置页内置「查看近期上报」明文 JSON 预览，支持随时一键关闭或通过 DO_NOT_TRACK=1 彻底禁用。'
              : 'Inspect exact JSON payloads anytime in Settings, toggle off instantly, or set DO_NOT_TRACK=1.'}
          </div>
        </div>

        <div class="seg-control">
          <button
            type="button"
            class={`seg-btn ${buildType() === 'source' ? 'is-active' : ''}`}
            onClick={() => setBuildType('source')}
          >
            {isZh() ? '源码自行构建（0 字节）' : 'Source Build (0 bytes)'}
          </button>
          <button
            type="button"
            class={`seg-btn ${buildType() === 'official' ? 'is-active' : ''}`}
            onClick={() => setBuildType('official')}
          >
            {isZh() ? '官方签名包（白名单样本）' : 'Official Build (Allowlist JSON)'}
          </button>
        </div>
      </div>

      <Show
        when={buildType() === 'official'}
        fallback={
          <div class="mini-code">
            {isZh()
              ? '// git clone && pnpm build\n// 公开源码仓不含任何遥测端点、DSN 或密钥。\n// 出站遥测与崩溃上报字节数：0 bytes（严格零外联）。'
              : '// git clone && pnpm build\n// Zero telemetry endpoints, DSNs, or keys exist in the public repository.\n// Outbound telemetry & crash bytes emitted: 0 bytes.'}
          </div>
        }
      >
        <pre class="mini-code" style={{ margin: 0 }}>
          {officialPayload}
        </pre>
      </Show>
    </div>
  );
}
