export interface TestFileHygieneCounts {
  sourceReads: number;
  realWaits: number;
}

export interface TestFileHygieneAnalysis extends TestFileHygieneCounts {
  relPath: string;
  sourceReadLines: number[];
  realWaitLines: number[];
  batchNamed: boolean;
}

export interface TestHygieneSnapshot {
  schemaVersion: number;
  files: Record<string, TestFileHygieneCounts>;
  batchNamedFiles: string[];
}

export interface TestHygieneComparison {
  violations: string[];
  improvements: string[];
}

export declare const REPO_ROOT: string;
export declare const DEFAULT_BASELINE_PATH: string;

export declare function isGuardExemptPath(relPath: string): boolean;
export declare function isBatchNamedTestFile(relPath: string): boolean;
export declare function analyzeTestFileContent(relPath: string, content: string): TestFileHygieneAnalysis;
export declare function scanRepository(repoRoot?: string): {
  totalFiles: number;
  analyses: TestFileHygieneAnalysis[];
  snapshot: TestHygieneSnapshot;
};
export declare function compareAgainstBaseline(
  currentSnapshot: TestHygieneSnapshot,
  baseline: TestHygieneSnapshot,
): TestHygieneComparison;
