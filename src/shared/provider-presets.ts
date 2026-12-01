import catalogPresets from './provider-catalog/presets.json';
import type { ModelPrice } from './model-routing';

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
  summary: string;
  summaryZh: string;
  endpointHint?: string;
  credentialNote: string;
  credentialNoteZh: string;
  supportsDirectEndpoint: boolean;
};

export type ProviderPreset = {
  id: string;
  name: string;
  nameEn?: string;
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
    summary:
      'Native AWS SigV4 signing is not bundled yet. Use an OpenAI/Anthropic-compatible Bedrock gateway via Custom provider, or configure AWS credentials once native signing lands.',
    summaryZh:
      '当前单机版暂未内置 AWS SigV4 原生签名。如需接入 Bedrock，可通过「自定义供应商」填写 OpenAI / Anthropic 兼容网关端点与密钥。',
    endpointHint: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    credentialNote: 'Checks ~/.aws/credentials or AWS_ACCESS_KEY_ID locally (read-only).',
    credentialNoteZh: '仅只读检查本机 ~/.aws/credentials 或 AWS 环境变量。',
    supportsDirectEndpoint: false,
  },
  'amazon-bedrock-eu-central-1': {
    kind: 'aws-bedrock',
    summary:
      'Native AWS SigV4 signing is not bundled yet. Connect via an OpenAI/Anthropic-compatible Bedrock gateway in Custom provider.',
    summaryZh: '当前单机版暂未内置 AWS SigV4 原生签名，建议通过「自定义供应商」接入 Bedrock 兼容网关端点。',
    endpointHint: 'https://bedrock-runtime.eu-central-1.amazonaws.com',
    credentialNote: 'Checks ~/.aws/credentials locally (read-only).',
    credentialNoteZh: '仅只读检查本机 ~/.aws/credentials。',
    supportsDirectEndpoint: false,
  },
  'azure-openai-responses': {
    kind: 'azure-openai',
    summary: 'Replace {resource} with your Azure AI Foundry resource name and provide your Azure API key.',
    summaryZh: '将端点中的 {resource} 替换为你的 Azure AI Foundry 资源名，并填写 Azure API Key。',
    endpointHint: 'https://my-resource.openai.azure.com/openai/v1',
    credentialNote: 'Uses OpenAI Responses v1 endpoint with API key authentication.',
    credentialNoteZh: '使用 OpenAI Responses v1 接口与 API Key 认证。',
    supportsDirectEndpoint: true,
  },
  'google-vertex': {
    kind: 'google-vertex',
    summary:
      'Native Google Vertex ADC / OAuth2 token minting and Gemini wire protocol are not bundled yet. Use a compatible OpenAI/Anthropic endpoint via Custom provider.',
    summaryZh:
      '当前单机版暂未内置 Google Vertex ADC 令牌签发与原生 Gemini 协议；可通过「自定义供应商」接入兼容网关端点。',
    endpointHint: 'https://us-central1-aiplatform.googleapis.com',
    credentialNote: 'Checks ~/.config/gcloud/application_default_credentials.json locally (read-only).',
    credentialNoteZh: '仅只读检查本机 ~/.config/gcloud/application_default_credentials.json。',
    supportsDirectEndpoint: false,
  },
  ollama: {
    kind: 'local-service',
    summary: 'Connect to a local Ollama server running on this Mac without an API key.',
    summaryZh: '连接本机运行的 Ollama 服务，无需 API Key。',
    endpointHint: 'http://127.0.0.1:11434/v1',
    credentialNote: 'Ensure Ollama is running locally (default port 11434).',
    credentialNoteZh: '请确保本机 Ollama 已启动（默认端口 11434）。',
    supportsDirectEndpoint: true,
  },
  lmstudio: {
    kind: 'local-service',
    summary: 'Connect to LM Studio’s local OpenAI-compatible server without an API key.',
    summaryZh: '连接本机 LM Studio 的 OpenAI 兼容服务，无需 API Key。',
    endpointHint: 'http://127.0.0.1:1234/v1',
    credentialNote: 'Enable Local Server in LM Studio (default port 1234).',
    credentialNoteZh: '请在 LM Studio 中启用本地服务（默认端口 1234）。',
    supportsDirectEndpoint: true,
  },
  vllm: {
    kind: 'local-service',
    summary: 'Connect to a local vLLM OpenAI-compatible endpoint.',
    summaryZh: '连接本机 vLLM 的 OpenAI 兼容端点。',
    endpointHint: 'http://127.0.0.1:8000/v1',
    credentialNote: 'Default port 8000; no API key required for local loopback.',
    credentialNoteZh: '默认端口 8000，本机回环地址无需 API Key。',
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
  const protocol = preset.id === 'xai-api' ? 'openai-chat' : modelProtocol(preset.protocol);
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
    models.set(id, { ...models.get(id), modelId: id, name, contextWindow, recommended: true, available, protocol });
  }
  return {
    ...preset,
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
  nameEn: 'Ollama (Local)',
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
