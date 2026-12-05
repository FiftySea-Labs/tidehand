import { type EdgeCacheLike, type SiteWorkerEnv, handleWorkerRequest } from './release-resolver';

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

function getDefaultEdgeCache(): EdgeCacheLike | undefined {
  const cfCaches = (globalThis as { caches?: { default?: EdgeCacheLike } }).caches;
  return cfCaches?.default;
}

export default {
  async fetch(request: Request, env: SiteWorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
    return handleWorkerRequest(request, env, {
      fetchImpl: (input, init) => fetch(input, init),
      edgeCache: getDefaultEdgeCache(),
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
  },
};
