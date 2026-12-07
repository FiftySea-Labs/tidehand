import type { ToolRuntimeGroup, ToolRuntimeId } from '../../../shared/model-runtimes';
import type { RuntimePlatformKey } from './assets';

export type ToolMetadata = {
  id: ToolRuntimeId;
  group: ToolRuntimeGroup;
  displayName: string;
  canManage: boolean;
  canSwitchSource: boolean;
  upgradeCommand?: string;
  defaultReleaseUrl: string;
  upstream:
    | { kind: 'github-latest'; repo: string; assetNames?: Readonly<Partial<Record<RuntimePlatformKey, string>>> }
    | {
        kind: 'github-releases-prefix';
        repo: string;
        tagPrefix: string;
        assetNames?: Readonly<Partial<Record<RuntimePlatformKey, string>>>;
      }
    | {
        kind: 'npm';
        pkg: string;
        releaseUrl: string;
        cliVersionField?: string;
        platformPackages?: Readonly<Partial<Record<RuntimePlatformKey, string>>>;
      }
    | { kind: 'python-eol' }
    | { kind: 'node-lts' };
};

export const TOOL_METADATA: Readonly<Record<ToolRuntimeId, ToolMetadata>> = {
  codex: {
    id: 'codex',
    group: 'harness',
    displayName: 'Codex CLI',
    canManage: true,
    canSwitchSource: true,
    upgradeCommand: 'npm i -g @openai/codex',
    defaultReleaseUrl: 'https://github.com/openai/codex/releases',
    upstream: {
      kind: 'github-latest',
      repo: 'openai/codex',
      assetNames: {
        'darwin-arm64': 'codex-package-aarch64-apple-darwin.tar.gz',
        'darwin-x64': 'codex-package-x86_64-apple-darwin.tar.gz',
        'linux-x64': 'codex-package-x86_64-unknown-linux-musl.tar.gz',
        'win32-x64': 'codex-package-x86_64-pc-windows-msvc.tar.gz',
      },
    },
  },
  claude: {
    id: 'claude',
    group: 'harness',
    displayName: 'Claude Code',
    canManage: true,
    canSwitchSource: true,
    upgradeCommand: 'npm i -g @anthropic-ai/claude-code',
    defaultReleaseUrl: 'https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk',
    upstream: {
      kind: 'npm',
      pkg: '@anthropic-ai/claude-agent-sdk',
      cliVersionField: 'claudeCodeVersion',
      releaseUrl: 'https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk',
      platformPackages: {
        'darwin-arm64': '@anthropic-ai/claude-agent-sdk-darwin-arm64',
        'darwin-x64': '@anthropic-ai/claude-agent-sdk-darwin-x64',
        'linux-x64': '@anthropic-ai/claude-agent-sdk-linux-x64',
        'win32-x64': '@anthropic-ai/claude-agent-sdk-win32-x64',
      },
    },
  },
  antigravity: {
    id: 'antigravity',
    group: 'harness',
    displayName: 'Antigravity CLI',
    canManage: true,
    canSwitchSource: true,
    upgradeCommand: 'agy update',
    defaultReleaseUrl: 'https://github.com/google-antigravity/antigravity-cli/releases',
    upstream: {
      kind: 'github-latest',
      repo: 'google-antigravity/antigravity-cli',
      assetNames: {
        'darwin-arm64': 'agy_cli_mac_arm64.tar.gz',
        'darwin-x64': 'agy_cli_mac_x64.tar.gz',
      },
    },
  },
  opencode: {
    id: 'opencode',
    group: 'harness',
    displayName: 'OpenCode CLI',
    canManage: true,
    canSwitchSource: true,
    upgradeCommand: 'npm i -g @opencode/cli',
    defaultReleaseUrl: 'https://www.npmjs.com/package/@opencode/cli',
    upstream: {
      kind: 'npm',
      pkg: '@opencode/cli',
      releaseUrl: 'https://www.npmjs.com/package/@opencode/cli',
      platformPackages: {
        'darwin-arm64': '@opencode/cli-darwin-arm64',
        'darwin-x64': '@opencode/cli-darwin-x64',
        'linux-x64': '@opencode/cli-linux-x64',
        'win32-x64': '@opencode/cli-windows-x64',
      },
    },
  },
  pi: {
    id: 'pi',
    group: 'harness',
    displayName: 'Pi Agent',
    canManage: true,
    canSwitchSource: true,
    defaultReleaseUrl: 'https://github.com/earendil-works/pi/releases',
    upstream: {
      kind: 'github-latest',
      repo: 'earendil-works/pi',
      assetNames: {
        'darwin-arm64': 'pi-darwin-arm64.tar.gz',
        'darwin-x64': 'pi-darwin-x64.tar.gz',
        'linux-x64': 'pi-linux-x64.tar.gz',
        'win32-x64': 'pi-windows-x64.zip',
      },
    },
  },
  'deepseek-harness': {
    id: 'deepseek-harness',
    group: 'harness',
    displayName: 'DeepSeek Harness (dsh)',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'npm i -g @deepseek-ai/dsh',
    defaultReleaseUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
    upstream: {
      kind: 'npm',
      pkg: '@deepseek-ai/dsh',
      releaseUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
    },
  },
  python: {
    id: 'python',
    group: 'toolchain',
    displayName: 'Python 3',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'brew upgrade python@3',
    defaultReleaseUrl: 'https://www.python.org/downloads/',
    upstream: { kind: 'python-eol' },
  },
  uv: {
    id: 'uv',
    group: 'toolchain',
    displayName: 'uv',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'uv self update || brew upgrade uv',
    defaultReleaseUrl: 'https://github.com/astral-sh/uv/releases',
    upstream: { kind: 'github-latest', repo: 'astral-sh/uv' },
  },
  node: {
    id: 'node',
    group: 'toolchain',
    displayName: 'Node.js',
    canManage: false,
    canSwitchSource: false,
    upgradeCommand: 'brew upgrade node',
    defaultReleaseUrl: 'https://nodejs.org/en/download',
    upstream: { kind: 'node-lts' },
  },
  'cua-driver': {
    id: 'cua-driver',
    group: 'toolchain',
    displayName: 'CUA Driver',
    canManage: false,
    canSwitchSource: false,
    defaultReleaseUrl: 'https://github.com/trycua/cua/releases',
    upstream: {
      kind: 'github-releases-prefix',
      repo: 'trycua/cua',
      tagPrefix: 'cua-driver-rs-v',
    },
  },
  'sherpa-onnx': {
    id: 'sherpa-onnx',
    group: 'toolchain',
    displayName: 'Sherpa-ONNX',
    canManage: false,
    canSwitchSource: false,
    defaultReleaseUrl: 'https://github.com/k2-fsa/sherpa-onnx/releases',
    upstream: { kind: 'github-latest', repo: 'k2-fsa/sherpa-onnx' },
  },
};
