import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type CloudGuidanceStatus = {
  awsCredentialsDetected: boolean;
  gcpAdcDetected: boolean;
  localServices: {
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
): Promise<CloudGuidanceStatus> {
  const [awsFile, gcpFile, ollama, lmstudio, vllm] = await Promise.all([
    fileExists(join(home, '.aws', 'credentials')),
    fileExists(
      env.GOOGLE_APPLICATION_CREDENTIALS || join(home, '.config', 'gcloud', 'application_default_credentials.json'),
    ),
    probeLocal ? probeLocalEndpoint('http://127.0.0.1:11434/v1/models') : Promise.resolve(false),
    probeLocal ? probeLocalEndpoint('http://127.0.0.1:1234/v1/models') : Promise.resolve(false),
    probeLocal ? probeLocalEndpoint('http://127.0.0.1:8000/v1/models') : Promise.resolve(false),
  ]);

  return {
    awsCredentialsDetected: awsFile || Boolean(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY),
    gcpAdcDetected: gcpFile,
    localServices: {
      ollama: { reachable: ollama, baseUrl: 'http://127.0.0.1:11434/v1' },
      lmstudio: { reachable: lmstudio, baseUrl: 'http://127.0.0.1:1234/v1' },
      vllm: { reachable: vllm, baseUrl: 'http://127.0.0.1:8000/v1' },
    },
  };
}
