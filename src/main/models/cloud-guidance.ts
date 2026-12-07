import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LocalModelServerProbe } from './local-servers';
import { discoverLocalMagpie, MAGPIE_DEFAULT_PORT } from './magpie';

export type CloudGuidanceStatus = {
  awsCredentialsDetected: boolean;
  gcpAdcDetected: boolean;
  localServices: {
    magpie: { reachable: boolean; baseUrl: string; version?: string };
    ollama: { reachable: boolean; baseUrl: string };
    lmstudio: { reachable: boolean; baseUrl: string };
    vllm: { reachable: boolean; baseUrl: string };
  };
};

async function fileExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function probeLocalEndpoint(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(400) });
    return res.ok || res.status === 401 || res.status === 404;
  } catch {
    return false;
  }
}

/**
 * Read-only local environment check for cloud credentials (AWS / GCP) and local
 * loopback inference services (Ollama, LM Studio, vLLM). Never reads secret contents.
 */
export async function inspectCloudAndLocalGuidance(
  home = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  probeLocal = true,
  sharedLocalServers?: () => Promise<LocalModelServerProbe[]>,
): Promise<CloudGuidanceStatus> {
  const [awsFile, gcpFile] = await Promise.all([
    fileExists(join(home, '.aws', 'credentials')),
    fileExists(
      env.GOOGLE_APPLICATION_CREDENTIALS || join(home, '.config', 'gcloud', 'application_default_credentials.json'),
    ),
  ]);

  let magpie = false;
  let magpieBaseUrl = `http://127.0.0.1:${MAGPIE_DEFAULT_PORT}/v1`;
  let magpieVersion: string | undefined;
  let ollama = false;
  let lmstudio = false;
  let vllm = false;
  if (probeLocal) {
    if (sharedLocalServers) {
      const servers = await sharedLocalServers();
      const magpieServer = servers.find((s) => s.id === 'magpie');
      if (magpieServer) {
        magpie = magpieServer.reachable;
        magpieBaseUrl = magpieServer.baseUrl;
        magpieVersion = magpieServer.version;
      }
      ollama = servers.some((s) => s.id === 'ollama' && s.reachable);
      lmstudio = servers.some((s) => s.id === 'lmstudio' && s.reachable);
      vllm = servers.some((s) => s.id === 'vllm' && s.reachable);
    } else {
      const [magpieProbe, o, l, v] = await Promise.all([
        discoverLocalMagpie({ timeoutMs: 400, homeDir: home, env, includeModels: false }),
        probeLocalEndpoint('http://127.0.0.1:11434/v1/models'),
        probeLocalEndpoint('http://127.0.0.1:1234/v1/models'),
        probeLocalEndpoint('http://127.0.0.1:8000/v1/models'),
      ]);
      magpie = magpieProbe.reachable;
      magpieBaseUrl = magpieProbe.baseUrl;
      magpieVersion = magpieProbe.version;
      ollama = o;
      lmstudio = l;
      vllm = v;
    }
  }

  return {
    awsCredentialsDetected: awsFile || Boolean(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY),
    gcpAdcDetected: gcpFile,
    localServices: {
      magpie: { reachable: magpie, baseUrl: magpieBaseUrl, ...(magpieVersion ? { version: magpieVersion } : {}) },
      ollama: { reachable: ollama, baseUrl: 'http://127.0.0.1:11434/v1' },
      lmstudio: { reachable: lmstudio, baseUrl: 'http://127.0.0.1:1234/v1' },
      vllm: { reachable: vllm, baseUrl: 'http://127.0.0.1:8000/v1' },
    },
  };
}
