import type { SharedStaticKey } from '@tidehand/i18n/shared';
import type { ModelPrice } from './model-routing';
import catalogPresets from './provider-catalog/presets.json';

export const modelProtocols = ['openai-chat', 'openai-responses', 'anthropic-messages'] as const;
export type ModelProtocol = (typeof modelProtocols)[number];

export function modelProtocol(value?: unknown): ModelProtocol {
  return modelProtocols.includes(value as ModelProtocol) ? (value as ModelProtocol) : 'openai-chat';
}

export type ProviderModel = {
  modelId: string;
  name: string;
  recommended: boolean;
  available: boolean;
  contextWindow?: number;
  maxOutput?: number;
  efforts?: string[];
  price?: ModelPrice;
  endpoint?: string;
  protocol?: ModelProtocol;
};

export type CloudGuidance = {
  kind: 'aws-bedrock' | 'azure-openai' | 'google-vertex' | 'local-service';
  summaryKey: SharedStaticKey;
  endpointHint?: string;
  credentialNoteKey: SharedStaticKey;
  supportsDirectEndpoint: boolean;
};

export type ProviderPreset = {
  id: string;
  name: string;
  englishName?: string;
  docsUrl?: string;
  region?: 'cn' | 'global';
  baseUrl: string;
  editable: boolean;
  local: boolean;
  protocol: ModelProtocol;
  available: boolean;
  guidance?: CloudGuidance;
  models: ProviderModel[];
};

// Bedrock and Vertex require AWS SigV4 or Google ADC/Vertex wire protocols that
// TideHand does not natively sign yet; keep them honest with explicit guidance.
const cloudManagedUnsupported = new Set(['amazon-bedrock', 'amazon-bedrock-eu-central-1', 'google-vertex']);
const standardApis = new Set(['openai-chat', 'openai-completions', 'openai-responses', 'anthropic-messages']);
const officialModels: Record<string, Array<[string, string, number?]>> = {
  'openai-api': [
    ['gpt-5.5', 'GPT-5.5'],
    ['gpt-5.4-mini', 'GPT-5.4 mini'],
  ],
  'anthropic-api': [
    ['claude-opus-5', 'Claude Opus 5', 1_000_000],
    ['claude-sonnet-5', 'Claude Sonnet 5', 1_000_000],
    ['claude-haiku-4-5', 'Claude Haiku 4.5', 200_000],
  ],
  'xai-api': [
    ['grok-4.6', 'Grok 4.6', 500_000],
    ['grok-4.5', 'Grok 4.5', 500_000],
    ['grok-4.3', 'Grok 4.3', 1_000_000],
  ],
};

const guidanceByPreset: Record<string, CloudGuidance> = {
  'amazon-bedrock': {
    kind: 'aws-bedrock',
    summaryKey: 'presets.providerGuidance.bedrock.summary',
    endpointHint: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    credentialNoteKey: 'presets.providerGuidance.bedrock.credentialNote',
    supportsDirectEndpoint: false,
  },
  'amazon-bedrock-eu-central-1': {
    kind: 'aws-bedrock',
    summaryKey: 'presets.providerGuidance.bedrockEu.summary',
    endpointHint: 'https://bedrock-runtime.eu-central-1.amazonaws.com',
    credentialNoteKey: 'presets.providerGuidance.bedrockEu.credentialNote',
    supportsDirectEndpoint: false,
  },
  'azure-openai-responses': {
    kind: 'azure-openai',
    summaryKey: 'presets.providerGuidance.azure.summary',
    endpointHint: 'https://my-resource.openai.azure.com/openai/v1',
    credentialNoteKey: 'presets.providerGuidance.azure.credentialNote',
    supportsDirectEndpoint: true,
  },
  'google-vertex': {
    kind: 'google-vertex',
    summaryKey: 'presets.providerGuidance.vertex.summary',
    endpointHint: 'https://us-central1-aiplatform.googleapis.com',
    credentialNoteKey: 'presets.providerGuidance.vertex.credentialNote',
    supportsDirectEndpoint: false,
  },
  ollama: {
    kind: 'local-service',
    summaryKey: 'presets.providerGuidance.ollama.summary',
    endpointHint: 'http://127.0.0.1:11434/v1',
    credentialNoteKey: 'presets.providerGuidance.ollama.credentialNote',
    supportsDirectEndpoint: true,
  },
  lmstudio: {
    kind: 'local-service',
    summaryKey: 'presets.providerGuidance.lmstudio.summary',
    endpointHint: 'http://127.0.0.1:1234/v1',
    credentialNoteKey: 'presets.providerGuidance.lmstudio.credentialNote',
    supportsDirectEndpoint: true,
  },
  vllm: {
    kind: 'local-service',
    summaryKey: 'presets.providerGuidance.vllm.summary',
    endpointHint: 'http://127.0.0.1:8000/v1',
    credentialNoteKey: 'presets.providerGuidance.vllm.credentialNote',
    supportsDirectEndpoint: true,
  },
};

type SourceModel = Omit<ProviderModel, 'available' | 'protocol' | 'price'> & {
  api?: string;
  protocol?: string;
  requestPath?: string;
  price?: Partial<ModelPrice>;
};

const basePresets: ProviderPreset[] = catalogPresets.map((preset) => {
  const protocol = modelProtocol(preset.protocol);
  const available = !cloudManagedUnsupported.has(preset.id);
  const models = new Map<string, ProviderModel>();
  for (const { api, protocol: wire, endpoint, requestPath, price, ...info } of preset.models as SourceModel[]) {
    const supported = available && (!api || standardApis.has(api)) && !requestPath;
    models.set(info.modelId, {
      ...info,
      recommended: info.recommended && supported,
      available: supported,
      endpoint,
      protocol: modelProtocol(wire ?? protocol),
      price:
        typeof price?.input === 'number' && typeof price.output === 'number'
          ? { input: price.input, output: price.output }
          : undefined,
    });
  }
  for (const [id, name, contextWindow] of officialModels[preset.id] ?? []) {
    const existing = models.get(id);
    models.set(id, {
      ...existing,
      modelId: id,
      name,
      contextWindow: contextWindow ?? existing?.contextWindow,
      recommended: true,
      available,
      protocol,
    });
  }
  const legacyEnglishNameKey = ['name', 'En'].join('');
  const rawRecord = preset as unknown as Record<string, unknown>;
  const rawEnglishName =
    typeof rawRecord[legacyEnglishNameKey] === 'string' ? (rawRecord[legacyEnglishNameKey] as string) : undefined;
  return {
    id: preset.id,
    docsUrl: preset.docsUrl,
    baseUrl: preset.baseUrl,
    local: preset.local,
    englishName: rawEnglishName,
    name:
      preset.id === 'openai-api'
        ? 'OpenAI'
        : preset.id === 'anthropic-api'
          ? 'Anthropic'
          : preset.id === 'xai-api'
            ? 'xAI'
            : preset.name,
    available,
    protocol,
    editable: preset.editable || preset.baseUrl.includes('{'),
    region: preset.region === 'cn' || preset.region === 'global' ? preset.region : undefined,
    guidance: guidanceByPreset[preset.id],
    models: [...models.values()],
  };
});

// Provide a first-class local Ollama preset alongside LM Studio and vLLM.
const localOllamaPreset: ProviderPreset = {
  id: 'ollama',
  name: 'Ollama (Local)',
  englishName: 'Ollama (Local)',
  docsUrl: 'https://ollama.com/download',
  baseUrl: 'http://127.0.0.1:11434/v1',
  editable: true,
  local: true,
  protocol: 'openai-chat',
  available: true,
  guidance: guidanceByPreset.ollama,
  models: [],
};

export const providerPresets: ProviderPreset[] = basePresets.some((item) => item.id === 'ollama')
  ? basePresets
  : [...basePresets, localOllamaPreset];

export function providerPreset(id: string): ProviderPreset | undefined {
  return providerPresets.find((item) => item.id === id);
}
