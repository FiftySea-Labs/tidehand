export declare const UNKNOWN_GIT_COMMIT: 'unknown';

export interface BuildInfo {
  appVersion: string;
  gitCommit: string;
}

export interface ResolveGitCommitOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  execGit?: () => string;
}

export interface ResolveBuildInfoOptions extends ResolveGitCommitOptions {
  rootDir?: string;
}

export declare function normalizeGitCommit(raw: unknown): string | undefined;
export declare function resolveGitCommit(options?: ResolveGitCommitOptions): string;
export declare function resolveBuildInfo(options?: ResolveBuildInfoOptions): BuildInfo;
export declare function createViteBuildDefines(buildInfo: BuildInfo): {
  __TIDEHAND_APP_VERSION__: string;
  __TIDEHAND_GIT_COMMIT__: string;
};
