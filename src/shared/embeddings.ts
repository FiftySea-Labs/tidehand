import type { Item } from './host-primitives';

export type EmbeddingProviderMode = 'disabled' | 'connection' | 'custom';
export type EmbeddingProtocol = 'openai-embeddings' | 'gemini-embeddings';

export interface EmbeddingSettingsRecord extends Item {
  id: 'default';
  enabled: boolean;
  mode: EmbeddingProviderMode;
  connectionId?: string;
  protocol: EmbeddingProtocol;
  baseUrl?: string;
  modelId: string;
  secretId?: string;
  dimensions?: number;
  updatedAt: number;
}

export interface PublicEmbeddingSettings {
  enabled: boolean;
  mode: EmbeddingProviderMode;
  connectionId?: string;
  protocol: EmbeddingProtocol;
  baseUrl?: string;
  modelId: string;
  hasApiKey: boolean;
  dimensions?: number;
  modelFingerprint?: string;
  effectiveEndpoint?: string;
  isLoopback?: boolean;
  updatedAt: number;
}

export interface EmbeddingIndexStats {
  totalVectors: number;
  projectChunkCount: number;
  memoryCount: number;
  messageCount: number;
  activeModelVectors: number;
  staleModelVectors: number;
  estimatedBytes: number;
  modelFingerprint?: string;
}

export interface EmbeddingStatusSnapshot {
  settings: PublicEmbeddingSettings;
  stats: EmbeddingIndexStats;
  indexing: boolean;
  queueDepth: number;
  lastError?: string;
  lastIndexedAt?: number;
}

export interface EmbeddingDiscoveredModel {
  modelId: string;
  name: string;
}

export interface EmbeddingDiscoveredProvider {
  id: string;
  kind: 'local' | 'connection';
  name: string;
  baseUrl: string;
  protocol: EmbeddingProtocol;
  reachable: boolean;
  isLoopback: boolean;
  connectionId?: string;
  models: EmbeddingDiscoveredModel[];
}

export interface EmbeddingTestResult {
  ok: boolean;
  dims?: number;
  latencyMs: number;
  modelFingerprint?: string;
  isLoopback?: boolean;
  error?: string;
}
