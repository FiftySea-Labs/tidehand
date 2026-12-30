import { z } from 'zod';
import { defineBuiltinTool, type BuiltinToolSpec } from './tool-registry';

export const MAX_WRITE_CHARS = 65_536;
export const MAX_WAIT_MS = 10_000;
const MAX_TERMINAL_COMMAND_CHARS = 32_000;

export const terminalStartSchema = z.strictObject({
  command: z.string().trim().min(1).max(MAX_TERMINAL_COMMAND_CHARS).describe('Shell command (<=32000 chars).'),
  cwd: z.string().trim().min(1).max(4096).optional().describe('Workspace subdir.'),
  allowNetwork: z.boolean().optional().describe('Allow network.'),
  vaultEnv: z
    .union([z.array(z.string()), z.record(z.string(), z.string())])
    .optional()
    .describe('Vault env keys or { ENV_VAR: vaultKey } map.'),
  waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe('Initial wait ms (0-10000, default 500).'),
  keepAliveAfterRun: z
    .boolean()
    .optional()
    .describe('Keep background service alive after this turn ends until explicitly stopped or session closes.'),
  backgroundService: z.boolean().optional().describe('Alias for keepAliveAfterRun for long-lived local dev servers.'),
});

export const terminalReadSchema = z.strictObject({
  terminalId: z.string().trim().min(1).max(128).optional().describe('Terminal ID (omit to list).'),
  cursor: z.number().int().min(0).optional().describe('Last seen cursor (default 0).'),
  waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe('Max wait ms for output (0-10000, default 0).'),
});

export const terminalWriteSchema = z.strictObject({
  terminalId: z.string().trim().min(1).max(128).describe('Terminal ID.'),
  data: z.string().max(MAX_WRITE_CHARS).describe('UTF-8 stdin data (max 65536 chars).'),
  eof: z.boolean().optional().describe('Close stdin after writing.'),
});

export const terminalStopSchema = z.strictObject({
  terminalId: z.string().trim().min(1).max(128).describe('Terminal ID.'),
});

export const TERMINAL_START_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_start',
  domain: 'workspace',
  description: 'Start a managed background terminal process in the workspace.',
  guidance:
    'Use for dev servers, watch tests, long builds, or interactive CLIs; read via terminal_read and stop via terminal_stop.',
  schema: terminalStartSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_WRITE_CHARS,
});

export const TERMINAL_READ_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_read',
  domain: 'workspace',
  description: 'List run background terminals or read incremental output by cursor.',
  guidance: 'Omit terminalId to list terminals; pass cursor from previous read for incremental output.',
  schema: terminalReadSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const TERMINAL_WRITE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_write',
  domain: 'workspace',
  description: 'Write UTF-8 data to a running background terminal stdin.',
  guidance: 'Set eof: true to close stdin after writing.',
  schema: terminalWriteSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_WRITE_CHARS + 4096,
});

export const TERMINAL_STOP_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'terminal_stop',
  domain: 'workspace',
  description: 'Stop a running background terminal process group and return tail output.',
  schema: terminalStopSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const TERMINAL_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  TERMINAL_START_SPEC,
  TERMINAL_READ_SPEC,
  TERMINAL_WRITE_SPEC,
  TERMINAL_STOP_SPEC,
];

export const TERMINAL_TOOL_NAMES: ReadonlySet<string> = new Set(TERMINAL_TOOL_SPECS.map((spec) => spec.name));
