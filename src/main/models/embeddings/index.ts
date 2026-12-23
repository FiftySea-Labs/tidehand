export {
  discoverEmbeddingProviders,
  inferEmbeddingProtocolForConnection,
  requestEmbeddingsBatch,
  resolveConnectionEmbeddingEndpoint,
} from './client';
export {
  buildPublicEmbeddingSettings,
  createEmbeddingSettingsHandlers,
  defaultEmbeddingSettings,
  EMBEDDING_SETTINGS_ID,
  readEmbeddingSettings,
  resolveEmbeddingTarget,
  type EmbeddingSettingsHandlersDeps,
} from './settings';
export {
  computeEmbeddingModelFingerprint,
  EMBEDDING_CUSTOM_SECRET_ID,
  EMBEDDING_INDEX_TIMEOUT_MS,
  EMBEDDING_QUERY_TIMEOUT_MS,
  EMBEDDING_TEST_TIMEOUT_MS,
  EmbeddingRequestError,
  isBlockedEmbeddingHost,
  MAX_EMBEDDING_BATCH_RESPONSE_BYTES,
  MAX_EMBEDDING_DIMS,
  MAX_EMBEDDING_DISCOVERY_RESPONSE_BYTES,
  MAX_EMBEDDING_ERROR_BYTES,
  MAX_EMBEDDING_MODEL_ID_CHARS,
  normalizeEmbeddingBaseUrl,
  normalizeEmbeddingEndpointForFingerprint,
  validateEmbeddingModelId,
  type EmbeddingBatchResult,
  type ResolvedEmbeddingTarget,
} from './types';
