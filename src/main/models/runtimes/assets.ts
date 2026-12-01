import type { ManagedRuntime } from '../../../shared/model-runtimes';

export type RuntimeAsset = {
  version: string;
  url: string;
  downloadBytes: number;
  expandedLimit: number;
  sha256: string;
  roots: readonly string[];
  entry: string;
  executables: Readonly<Record<string, string>>;
  team?: string;
};

export const darwinArm64Assets: Readonly<Record<ManagedRuntime, RuntimeAsset>> = {
  codex: {
    version: '0.172.0',
    url: 'https://github.com/openai/codex/releases/download/rust-v0.172.0/codex-package-aarch64-apple-darwin.tar.gz',
    downloadBytes: 179_280_925,
    expandedLimit: 550_000_000,
    sha256: '0970016d48209a09c4039139629ed79b4a31c5e3d864e792c043419d98fa6466',
    roots: ['bin', 'codex-package.json', 'codex-path', 'codex-resources'],
    entry: 'bin/codex',
    executables: {
      'bin/codex': 'f30a99714dc984876864239ef60563949b1e21421a7c9180422f51fd39186bc6',
      'bin/codex-code-mode-host': '0694f0e5c606a0015786cb94fb527b9526b4d892574cf5ba0e6bc7618cbc0d9d',
      'bin/codex-exec-server': '5add3be98ac625b1a6a2b3062f058d17a13466abf12e5c8a74795764f337622e',
      'codex-path/rg': '80a40205d7e4bf50a9ea1d533972e175f0b9a81d7a411d0401ea6a9271251551',
    },
    team: '2DC432GLL2',
  },
  pi: {
    version: '1.6.1',
    url: 'https://github.com/earendil-works/pi/releases/download/v1.6.1/pi-darwin-arm64.tar.gz',
    downloadBytes: 48_153_395,
    expandedLimit: 140_000_000,
    sha256: 'd8fd8e24c2a5054ae383d83b26f6eb6f950edf613917e434a52394f44cd4d933',
    roots: ['pi'],
    entry: 'pi/pi',
    executables: { 'pi/pi': '1e5becc92c83277adf2ff034aa3408883290f211ee85b5476a862ca767001157' },
  },
  antigravity: {
    version: '1.5.18',
    url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.18/agy_cli_mac_arm64.tar.gz',
    downloadBytes: 85_682_861,
    expandedLimit: 260_000_000,
    sha256: 'f154fdbe81885c36565b74615a9ef6c7c92fb9c2bc29acb0a300bc5990691871',
    roots: ['antigravity'],
    entry: 'antigravity',
    executables: { antigravity: '89d0b97a9ebcefcaebbdfe4ffeb2de877ef92ee4504de188e35a38489136be13' },
    team: 'EQHXZ8M8AV',
  },
  opencode: {
    version: '2.2.5',
    url: 'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.2.5.tgz',
    downloadBytes: 105_814_595,
    expandedLimit: 260_000_000,
    sha256: 'dfd827de3281b4c3ca2b0bfc8f4beb103fa660c419d148a1a515c4344f9e9c02',
    roots: ['package'],
    entry: 'package/bin/opencode',
    executables: { 'package/bin/opencode': 'abe4d88594bffb12b364375b8a6732d2d1f7a977195ed1a35c5c76f8e89c9e0e' },
    team: '5NZ4Q7NXJ4',
  },
};

// Future app releases can retain a previously shipped asset here after testing
// that it remains compatible with the new app's protocol and safety checks.
export const darwinArm64Fallbacks: Readonly<Record<ManagedRuntime, readonly RuntimeAsset[]>> = {
  codex: [],
  pi: [],
  antigravity: [],
  opencode: [],
};

export type RuntimePlatformKey = 'darwin-arm64' | 'darwin-x64' | 'win32-x64' | 'linux-x64';

export const runtimeAssetsByPlatform: Readonly<
  Record<RuntimePlatformKey, Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>>>
> = {
  'darwin-arm64': darwinArm64Assets,
  // x64 / Windows / Linux managed manifests populate as signed release artifacts are pinned;
  // local system binaries remain auto-discovered across all platforms via `probe.ts`.
  'darwin-x64': {},
  'win32-x64': {},
  'linux-x64': {},
};

export function resolveManagedRuntimeAssets(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>> | undefined {
  const key = `${platform}-${arch}` as RuntimePlatformKey;
  return runtimeAssetsByPlatform[key];
}
