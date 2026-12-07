import type { SharedStaticKey } from '@tidehand/i18n/shared';
import type { ModelPrice } from './model-routing';
import catalogPresets from './provider-catalog/presets.json';

export const modelProtocols = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'azure-openai-responses',
  'bedrock-converse-stream',
  'google-vertex',
  'mistral-conversations',
] as const;
export type ModelProtocol = (typeof modelProtocols)[number];

export const MODEL_PROTOCOL_LABELS: Readonly<Record<ModelProtocol, string>> = {
  'openai-chat': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Gemini (Generative AI)',
  'azure-openai-responses': 'Azure OpenAI Responses',
  'bedrock-converse-stream': 'Amazon Bedrock Converse',
  'google-vertex': 'Google Vertex AI',
  'mistral-conversations': 'Mistral Conversations',
};

export const MAGPIE_ROUTING_GROUP_SUPPLIER = 'Routing Group';

export function adaptMagpieUrlForProtocol(url: string, targetProtocol: ModelProtocol): string {
  const trimmed = url.trim().replace(/\/+$/u, '');
  if (!trimmed) return trimmed;
  const withoutV1 = trimmed.endsWith('/v1') ? trimmed.slice(0, -'/v1'.length) : trimmed;
  if (targetProtocol === 'anthropic-messages' || targetProtocol === 'google-generative-ai') {
    return withoutV1;
  }
  return `${withoutV1}/v1`;
}

export function modelProtocol(value?: unknown): ModelProtocol {
  if (value === 'openai-completions') return 'openai-chat';
  return modelProtocols.includes(value as ModelProtocol) ? (value as ModelProtocol) : 'openai-chat';
}

export type ProviderModel = {
  modelId: string;
  name: string;
  recommended: boolean;
  available: boolean;
  contextWindow?: number;
  maxOutput?: number;
  images?: boolean;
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

// All 8 native wire protocols (including AWS Bedrock SigV4/Bearer and Google Vertex ADC/Key)
// are natively supported through Pi's wire adapters and TideHand's local gateway.
const standardApis = new Set<string>([...modelProtocols, 'openai-completions']);
const officialModels: Record<string, Array<[string, string, number?, number?]>> = {
  'openai-api': [
    ['gpt-5.5', 'GPT-5.5', 400_000, 128_000],
    ['gpt-5.4-mini', 'GPT-5.4 mini', 400_000, 128_000],
  ],
  'anthropic-api': [
    ['claude-opus-5', 'Claude Opus 5', 1_000_000, 64_000],
    ['claude-sonnet-5', 'Claude Sonnet 5', 1_000_000, 64_000],
    ['claude-haiku-4-5', 'Claude Haiku 4.5', 200_000, 64_000],
  ],
  'xai-api': [
    ['grok-4.6', 'Grok 4.6', 500_000, 64_000],
    ['grok-4.5', 'Grok 4.5', 500_000, 64_000],
    ['grok-4.3', 'Grok 4.3', 1_000_000, 64_000],
  ],
};

function inferDefaultModelCapabilities(modelId: string): {
  efforts?: string[];
  images?: boolean;
  maxOutput?: number;
} {
  const id = modelId.toLowerCase();
  const supportsExtended = /(?:^|\/)(?:gpt-5|claude-(?:opus|sonnet)-(?:4-[7-9]|5)|o[34](?:-|$))/u.test(id);
  const supportsReasoning =
    supportsExtended ||
    /(?:^|\/)(?:o1(?:-|$)|claude-(?:opus|sonnet|haiku)-(?:3-7|4)|gemini-(?:2\.5|3|4)|grok-4|deepseek-(?:r1|reasoner|v4)|qwen3|qwq|glm-(?:4\.[5-9]|5)|kimi-k(?:2\.5|3)|minimax-m(?:2\.[5-9]|3|4)|magistral)/u.test(
      id,
    );
  const supportsVision =
    /(?:^|\/)(?:gpt-(?:4o|4\.1|4\.5|5)|o[134](?:-|$)|claude-(?:3|4|5|opus|sonnet|haiku)|gemini-|grok-(?:2-vision|3|4)|qwen.*vl|glm-4v|glm-5|kimi-k(?:2\.5|3)|pixtral|llama-4)/u.test(
      id,
    );
  return {
    ...(supportsReasoning
      ? { efforts: supportsExtended ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high'] }
      : {}),
    ...(supportsVision ? { images: true } : {}),
  };
}

const guidanceByPreset: Record<string, CloudGuidance> = {
  'amazon-bedrock': {
    kind: 'aws-bedrock',
    summaryKey: 'presets.providerGuidance.bedrock.summary',
    endpointHint: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    credentialNoteKey: 'presets.providerGuidance.bedrock.credentialNote',
    supportsDirectEndpoint: true,
  },
  'amazon-bedrock-eu-central-1': {
    kind: 'aws-bedrock',
    summaryKey: 'presets.providerGuidance.bedrockEu.summary',
    endpointHint: 'https://bedrock-runtime.eu-central-1.amazonaws.com',
    credentialNoteKey: 'presets.providerGuidance.bedrockEu.credentialNote',
    supportsDirectEndpoint: true,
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
    supportsDirectEndpoint: true,
  },
  magpie: {
    kind: 'local-service',
    summaryKey: 'presets.providerGuidance.magpie.summary',
    endpointHint: 'http://127.0.0.1:3425/v1',
    credentialNoteKey: 'presets.providerGuidance.magpie.credentialNote',
    supportsDirectEndpoint: true,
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
  const available = true;
  const models = new Map<string, ProviderModel>();
  for (const { api, protocol: wire, endpoint, requestPath, price, ...info } of preset.models as SourceModel[]) {
    const supported = available && (!api || standardApis.has(api)) && !requestPath;
    const inferred = inferDefaultModelCapabilities(info.modelId);
    models.set(info.modelId, {
      ...info,
      efforts: info.efforts?.length ? info.efforts : inferred.efforts,
      images: info.images ?? inferred.images,
      maxOutput: info.maxOutput ?? inferred.maxOutput,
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
  for (const [id, name, contextWindow, maxOutput] of officialModels[preset.id] ?? []) {
    const existing = models.get(id);
    const inferred = inferDefaultModelCapabilities(id);
    models.set(id, {
      ...existing,
      modelId: id,
      name,
      contextWindow: contextWindow ?? existing?.contextWindow,
      maxOutput: maxOutput ?? existing?.maxOutput ?? inferred.maxOutput,
      efforts: existing?.efforts?.length ? existing.efforts : inferred.efforts,
      images: existing?.images ?? inferred.images,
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
