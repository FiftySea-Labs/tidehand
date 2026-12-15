/**
 * Shared types for TideHand's background command status capsule (AI-managed
 * sandboxed terminals) and interactive workspace PTY terminal (desktop user-only).
 * Pure type definitions with zero Node.js or Electron imports.
 */

export interface BackgroundTerminalSummary {
  terminalId: string;
  runId: string;
  botId?: string;
  sessionId?: string;
  command: string;
  cwd: string;
  running: boolean;
  keepAliveAfterRun: boolean;
  stalled: boolean;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  lastOutputAt: number;
  serviceUrls: string[];
}

export interface BackgroundTerminalTail {
  terminalId: string;
  command: string;
  cwd: string;
  running: boolean;
  stalled: boolean;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  lastOutputAt: number;
  serviceUrls: string[];
  tail: string;
  lines: string[];
}

export interface PtyOpenResult {
  terminalId: string;
  botId: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  seq: number;
  scrollback: string;
  reused: boolean;
}

export type PtyPushEvent =
  | {
      kind: 'data';
      terminalId: string;
      botId: string;
      seq: number;
      data: string;
    }
  | {
      kind: 'exit';
      terminalId: string;
      botId: string;
      exitCode: number | null;
      signal: number | null;
    };
