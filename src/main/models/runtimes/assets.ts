import type { ManagedRuntime } from '../../../shared/model-runtimes';

export type RuntimeAsset = {
  version: string;
  url: string;
  downloadBytes: number;
  /**
   * Optional download byte ceiling used for dynamic npm tarballs whose exact
   * compressed size is unknown ahead of time (enforced alongside SRI digest).
   */
  maxDownloadBytes?: number;
  expandedLimit: number;
  /** Hex SHA-256 of the archive (required for pinned assets; optional when `integrity` SRI is supplied). */
  sha256: string;
  /** Optional Subresource Integrity digest (e.g. `sha512-<base64>` from npm `dist.integrity`). */
  integrity?: string;
  roots: readonly string[];
  entry: string;
  executables: Readonly<Record<string, string>>;
  team?: string;
  /** Optional explicit archive format (`tar.gz`, `zip`, or `raw` single binary); defaults from URL extension. */
  archiveFormat?: 'tar.gz' | 'zip' | 'raw';
  /**
   * When true (only permitted for unsigned/non-team binaries), `installRuntime`
   * verifies the pinned upstream executable SHA-256 first and applies a local
   * ad-hoc `codesign --force --sign -` if the archive's embedded signature is
   * invalid (for example, Bun single-file x64 builds with appended payload segments).
   */
  adHocResign?: boolean;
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
  claude: {
    version: '2.1.263',
    url: 'https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-darwin-arm64/-/claude-agent-sdk-darwin-arm64-0.3.263.tgz',
    downloadBytes: 87_267_293,
    expandedLimit: 500_000_000,
    sha256: 'd4abc03ae93e556996dbcefe32b01016dc2f9ae96fec2262f48d30177ce3fce4',
    roots: ['package'],
    entry: 'package/claude',
    executables: { 'package/claude': 'ef5d2909c8af49f31ab6d5487e90316777bc2fac170adfe8160716caa8aaf4f9' },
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
    version: '2.4.4',
    url: 'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.4.4.tgz',
    downloadBytes: 115_524_048,
    expandedLimit: 280_000_000,
    sha256: 'a54e3fd88862c08712e880e474c83f0c0a3ff0c36209c51e8c438cf8a6062f79',
    roots: ['package'],
    entry: 'package/bin/opencode',
    executables: { 'package/bin/opencode': '851e507346b7c90b3ec50b3b7034bef03f70980f3f52dc38db3a9561856013c5' },
    team: '5NZ4Q7NXJ4',
  },
};

export const darwinX64Assets: Readonly<Record<ManagedRuntime, RuntimeAsset>> = {
  codex: {
    version: '0.172.0',
    url: 'https://github.com/openai/codex/releases/download/rust-v0.172.0/codex-package-x86_64-apple-darwin.tar.gz',
    downloadBytes: 194_297_241,
    expandedLimit: 580_000_000,
    sha256: 'b5e94828f45171f13d81de2b96cae05c0b7e6a7f2f7d3c9d4e748be3d3906c02',
    roots: ['bin', 'codex-package.json', 'codex-path', 'codex-resources'],
    entry: 'bin/codex',
    executables: {
      'bin/codex': '1464635556e3092fc8a4a341013106491a6d38c024443a8c407129544f45686d',
      'bin/codex-code-mode-host': 'cdd9fece9109a41c924b8552b670fed96f31d4358fb1ef735adcea3142ea26ff',
      'bin/codex-exec-server': '992bcbb5a9b4ef363b4007474f8b71af2ee7cbe3bd6c34d1f89eb9e7374740ec',
      'codex-path/rg': '82e2206a7d6c387933259deb30c369a0057ae260e12b5ee2a85a6d250eac710e',
    },
    team: '2DC432GLL2',
  },
  claude: {
    version: '2.1.263',
    url: 'https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-darwin-x64/-/claude-agent-sdk-darwin-x64-0.3.263.tgz',
    downloadBytes: 91_268_007,
    expandedLimit: 520_000_000,
    sha256: '4dfca0f909e135d737d33c58449830205f6e23a80a1451e393cd8984e714dea7',
    roots: ['package'],
    entry: 'package/claude',
    executables: { 'package/claude': 'a94a8b229fa85c3a316c6b4a35e0aa22bec1aabbd3d1422826ce1d10ddc88751' },
  },
  pi: {
    version: '1.6.1',
    url: 'https://github.com/earendil-works/pi/releases/download/v1.6.1/pi-darwin-x64.tar.gz',
    downloadBytes: 50_662_371,
    expandedLimit: 160_000_000,
    sha256: '5c2df5744c7828cc8b78c5665a3a785cc073130005c711d35017c6a5c419169a',
    roots: ['pi'],
    entry: 'pi/pi',
    executables: { 'pi/pi': '0813f054a7329d3eaf8d3b4d80102453df7b234e85f365f2aaae8c1a1e659d3b' },
    adHocResign: true,
  },
  antigravity: {
    version: '1.5.18',
    url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.18/agy_cli_mac_x64.tar.gz',
    downloadBytes: 91_234_169,
    expandedLimit: 280_000_000,
    sha256: '113e058df8c3e488c90f64ebb1dbdf7763ca01af7027ecfd73ae189f3c530366',
    roots: ['antigravity'],
    entry: 'antigravity',
    executables: { antigravity: 'a024cd023ffe1774b70cae3f2a12ee5c4fc433545c86e9fe2c5c432f46ff12c8' },
    team: 'EQHXZ8M8AV',
  },
  opencode: {
    version: '2.4.4',
    url: 'https://registry.npmjs.org/@opencode/cli-darwin-x64/-/cli-darwin-x64-2.4.4.tgz',
    downloadBytes: 115_637_613,
    expandedLimit: 280_000_000,
    sha256: '7ae410ecb61743ef15e56ef2f5788d5a681eca784ad60975eabb1fd3461759e8',
    roots: ['package'],
    entry: 'package/bin/opencode',
    executables: { 'package/bin/opencode': '783a1c1cb6460db518dd6c3bd2202616478b6516de13a3fa16d3dad2e11fdab2' },
    team: '5NZ4Q7NXJ4',
  },
};

// Future app releases can retain a previously shipped asset here after testing
// that it remains compatible with the new app's protocol and safety checks.
export const darwinArm64Fallbacks: Readonly<Record<ManagedRuntime, readonly RuntimeAsset[]>> = {
  codex: [],
  claude: [],
  pi: [],
  antigravity: [],
  opencode: [],
};

export const darwinX64Fallbacks: Readonly<Record<ManagedRuntime, readonly RuntimeAsset[]>> = {
  codex: [],
  claude: [],
  pi: [],
  antigravity: [],
  opencode: [],
};

export type RuntimePlatformKey = 'darwin-arm64' | 'darwin-x64' | 'win32-x64' | 'linux-x64';

export const linuxX64Assets: Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>> = {
  codex: {
    version: '0.174.0',
    url: 'https://github.com/openai/codex/releases/download/rust-v0.174.0/codex-package-x86_64-unknown-linux-musl.tar.gz',
    downloadBytes: 187_892_105,
    expandedLimit: 580_000_000,
    sha256: 'c354d08714521549f1b7f68de00c1eceab1672ef621f421e803ba056a7a51013',
    roots: ['bin', 'codex-package.json', 'codex-path', 'codex-resources'],
    entry: 'bin/codex',
    executables: {},
  },
  claude: {
    version: '2.1.337',
    url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/linux-x64/claude',
    archiveFormat: 'raw',
    downloadBytes: 428_306_920,
    expandedLimit: 520_000_000,
    sha256: 'e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282',
    roots: ['claude'],
    entry: 'claude',
    executables: { claude: 'e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282' },
  },
  pi: {
    version: '1.8.0',
    url: 'https://github.com/earendil-works/pi/releases/download/v1.8.0/pi-linux-x64.tar.gz',
    downloadBytes: 59_026_468,
    expandedLimit: 180_000_000,
    sha256: 'acb943e33e71fe6f4db786f869724d3f43fa20dccac5d6b6b7e0d7461831a2f0',
    roots: ['pi'],
    entry: 'pi/pi',
    executables: {},
  },
};

export const win32X64Assets: Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>> = {
  codex: {
    version: '0.174.0',
    url: 'https://github.com/openai/codex/releases/download/rust-v0.174.0/codex-package-x86_64-pc-windows-msvc.tar.gz',
    downloadBytes: 197_655_995,
    expandedLimit: 600_000_000,
    sha256: '046e192bf216ee99937a2fbfec376446a1aa3fc4983099e5f7b2f037c76b7bee',
    roots: ['bin', 'codex-package.json', 'codex-path', 'codex-resources'],
    entry: 'bin/codex.exe',
    executables: {},
  },
  claude: {
    version: '2.1.337',
    url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/win32-x64/claude.exe',
    archiveFormat: 'raw',
    downloadBytes: 381_035_680,
    expandedLimit: 480_000_000,
    sha256: '22c67de30d21ccd540329b9c81d045f023338be79ebfbce700be8656bae44a9a',
    roots: ['claude.exe'],
    entry: 'claude.exe',
    executables: { 'claude.exe': '22c67de30d21ccd540329b9c81d045f023338be79ebfbce700be8656bae44a9a' },
  },
  pi: {
    version: '1.8.0',
    url: 'https://github.com/earendil-works/pi/releases/download/v1.8.0/pi-windows-x64.zip',
    archiveFormat: 'zip',
    downloadBytes: 62_045_181,
    expandedLimit: 200_000_000,
    sha256: '0281e77aa0f6f0c7d7dbdc06dd1506595641fc33668bade8ab5e319d686ed879',
    roots: ['pi'],
    entry: 'pi/pi.exe',
    executables: {},
  },
};

export const runtimeAssetsByPlatform: Readonly<
  Record<RuntimePlatformKey, Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>>>
> = {
  'darwin-arm64': darwinArm64Assets,
  'darwin-x64': darwinX64Assets,
  'win32-x64': win32X64Assets,
  'linux-x64': linuxX64Assets,
};

const runtimeFallbacksByPlatform: Readonly<
  Partial<Record<RuntimePlatformKey, Readonly<Record<ManagedRuntime, readonly RuntimeAsset[]>>>>
> = {
  'darwin-arm64': darwinArm64Fallbacks,
  'darwin-x64': darwinX64Fallbacks,
};

export function resolveManagedRuntimeAssets(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Readonly<Partial<Record<ManagedRuntime, RuntimeAsset>>> | undefined {
  const key = `${platform}-${arch}` as RuntimePlatformKey;
  return runtimeAssetsByPlatform[key];
}

export function resolveManagedRuntimeFallbacks(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Readonly<Record<ManagedRuntime, readonly RuntimeAsset[]>> | undefined {
  const key = `${platform}-${arch}` as RuntimePlatformKey;
  return runtimeFallbacksByPlatform[key];
}
