import { createRequire } from 'node:module';
import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

const requireFromHere = createRequire(import.meta.url);
const requireFromVitest = createRequire(requireFromHere.resolve('vitest/package.json'));

export default defineWorkersConfig({
  resolve: {
    alias: {
      '@vitest/spy': requireFromVitest.resolve('@vitest/spy'),
    },
  },
  test: {
    poolOptions: {
      workers: {
        wrangler: {
          configPath: './wrangler.jsonc',
          environment: 'staging',
        },
        miniflare: {
          workers: [
            {
              name: 'tidehand-push-cf-staging',
              modules: true,
              script:
                'export default { fetch() { return new Response(JSON.stringify({ accepted: true, forwarded: false, outcome: "unconfigured" }), { status: 202, headers: { "content-type": "application/json" } }); } }',
            },
          ],
        },
        // Durable Object WebSocket Hibernation requires isolatedStorage disabled in workerd tests.
        isolatedStorage: false,
      },
    },
  },
});
