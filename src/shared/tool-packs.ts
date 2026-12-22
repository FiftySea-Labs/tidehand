/**
 * Shared contracts for installable Tool / Device Runtime Packs (Stage 4).
 *
 * Tool Packs package domain-specific stdio MCP bridges (3D printer LAN control,
 * hardware serial/CAD/EDA bench CLI, academic research, etc.) with declarative
 * runtime binary probes, approval-tier annotations, and clean MCP server lifecycle.
 */

import type { ScenarioPackCategory } from './scenario-packs';

export interface ToolPackEnvField {
  readonly key: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly secret?: boolean;
}

export interface ToolPackBinaryRequirement {
  readonly bin: string;
  readonly label: string;
  readonly optional?: boolean;
}

export interface ToolPackBinaryProbeStatus {
  readonly bin: string;
  readonly label: string;
  readonly optional: boolean;
  readonly available: boolean;
  readonly resolvedPath?: string;
}

export interface ToolPackCatalogItem {
  id: string;
  version: string;
  category: ScenarioPackCategory;
  name: string;
  description: string;
  toolNames: string[];
  envFields: ToolPackEnvField[];
  binaries: ToolPackBinaryProbeStatus[];
  installed: boolean;
  installedVersion?: string;
  updateAvailable?: boolean;
  mcpServerId?: string;
}
